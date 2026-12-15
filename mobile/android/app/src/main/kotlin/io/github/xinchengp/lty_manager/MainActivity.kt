package io.github.xinchengp.lty_manager

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.OpenableColumns
import android.view.WindowManager
import android.app.WallpaperManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

class MainActivity : FlutterActivity() {
    private var shareSink: EventChannel.EventSink? = null
    private val pendingShares = mutableListOf<Map<String, Any?>>()
    private var wakeLock: PowerManager.WakeLock? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "lty/native")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "setKeepScreenOn" -> {
                        val on = call.arguments as? Boolean ?: false
                        setKeepScreenOn(on)
                        result.success(true)
                    }
                    "setCpuWakeLock" -> {
                        val on = call.arguments as? Boolean ?: false
                        setCpuWakeLock(on)
                        result.success(true)
                    }
                    "setWallpaper" -> {
                        val path = call.argument<String>("path") ?: ""
                        val lockScreen = call.argument<Boolean>("lockScreen") ?: false
                        // 解码最大 4096 边的大图 + WallpaperManager.setBitmap 都很耗时，
                        // method channel 回调默认跑在主线程，直接做会让「设为壁纸」卡住界面；
                        // 放后台线程做，完成后回主线程回传结果（Result 只能在主线程回调）。
                        Thread {
                            val ok = setWallpaper(path, lockScreen)
                            runOnUiThread {
                                try {
                                    result.success(ok)
                                } catch (_: Throwable) {
                                    // 页面已销毁时忽略
                                }
                            }
                        }.start()
                    }
                    "shareImage" -> {
                        val path = call.argument<String>("path") ?: ""
                        val mime = call.argument<String>("mime") ?: "image/*"
                        result.success(shareImage(path, mime))
                    }
                    "shareText" -> {
                        val text = call.arguments as? String ?: ""
                        result.success(shareText(text))
                    }
                    "notify" -> {
                        notify(
                            id = call.argument<Int>("id") ?: 1001,
                            title = call.argument<String>("title") ?: "",
                            body = call.argument<String>("body") ?: "",
                        )
                        result.success(null)
                    }
                    "requestNotificationPermission" -> {
                        requestNotificationPermission()
                        result.success(null)
                    }
                    "consumeInitialShare" -> {
                        val items = ArrayList(pendingShares)
                        pendingShares.clear()
                        result.success(items)
                    }
                    else -> result.notImplemented()
                }
            }

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, "lty/incoming_share")
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    shareSink = events
                    if (pendingShares.isNotEmpty()) {
                        events?.success(ArrayList(pendingShares))
                        pendingShares.clear()
                    }
                }

                override fun onCancel(arguments: Any?) {
                    shareSink = null
                }
            })

        handleShareIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleShareIntent(intent)
    }

    override fun onDestroy() {
        setCpuWakeLock(false)
        super.onDestroy()
    }

    // ---------- 分享接收 ----------

    private fun handleShareIntent(intent: Intent?) {
        if (intent == null) return
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
        val type = intent.type ?: ""
        val items = mutableListOf<Map<String, Any?>>()

        if (action == Intent.ACTION_SEND_MULTIPLE) {
            val uris = mutableListOf<Uri>()
            if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                    ?.let { uris.addAll(it) }
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
                    ?.let { uris.addAll(it) }
            }
            if (uris.isEmpty()) {
                intent.clipData?.let { clip ->
                    for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { uris.add(it) }
                }
            }
            for (uri in uris) {
                copySharedUri(uri, type)?.let { items.add(it) }
            }
        } else {
            val extraUri = if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            }
            val uri = extraUri ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.uri
            if (uri != null) {
                copySharedUri(uri, type)?.let { items.add(it) }
            } else {
                val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
                if (text.isNotEmpty()) {
                    items.add(
                        mapOf(
                            "text" to text,
                            "name" to "",
                            "size" to 0,
                            "mime" to "text/plain",
                        ),
                    )
                }
            }
        }

        if (items.isEmpty()) return
        val sink = shareSink
        if (sink != null) {
            sink.success(items)
        } else {
            pendingShares.addAll(items)
        }
    }

    private fun displayName(resolver: ContentResolver, uri: Uri): String? {
        return try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun extensionFor(mime: String): String {
        return when {
            mime == "image/jpeg" -> "jpg"
            mime == "image/png" -> "png"
            mime == "image/webp" -> "webp"
            mime == "image/gif" -> "gif"
            mime == "image/heic" || mime == "image/heif" -> "heic"
            mime == "image/avif" -> "avif"
            mime == "image/bmp" -> "bmp"
            else -> ""
        }
    }

    private fun copySharedUri(uri: Uri, declaredMime: String): Map<String, Any?>? {
        return try {
            val resolver = contentResolver
            val mime = declaredMime.ifEmpty { resolver.getType(uri) ?: "" }
            var name = displayName(resolver, uri)?.trim().orEmpty()
            if (name.isEmpty()) name = "shared_${System.currentTimeMillis()}"
            val ext = name.substringAfterLast('.', "").lowercase()
            if (ext.isEmpty()) {
                val add = extensionFor(mime)
                if (add.isNotEmpty()) name = "$name.$add"
            }
            val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").take(100)
            val dir = File(cacheDir, "share_in").apply { mkdirs() }
            val out = File(
                dir,
                "${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(6)}_$safe",
            )
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(out).use { output -> input.copyTo(output) }
            } ?: return null
            mapOf(
                "path" to out.absolutePath,
                "name" to safe,
                "size" to out.length(),
                "mime" to mime,
            )
        } catch (_: Exception) {
            null
        }
    }

    // ---------- 壁纸 / 分享出去 ----------

    private fun setWallpaper(path: String, lockScreen: Boolean): Boolean {
        if (path.isBlank()) return false
        val file = File(path)
        if (!file.exists()) return false
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(path, bounds)
            val maxSide = maxOf(bounds.outWidth, bounds.outHeight)
            var sample = 1
            while (maxSide > 0 && maxSide / sample > 4096) sample *= 2
            val options = BitmapFactory.Options().apply { inSampleSize = sample }
            val bitmap = BitmapFactory.decodeFile(path, options) ?: return false
            val manager = WallpaperManager.getInstance(this)
            val flag = if (lockScreen) WallpaperManager.FLAG_LOCK else WallpaperManager.FLAG_SYSTEM
            manager.setBitmap(bitmap, null, true, flag)
            bitmap.recycle()
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun shareImage(path: String, mime: String): Boolean {
        if (path.isBlank()) return false
        val file = File(path)
        if (!file.exists()) return false
        return try {
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = mime.ifBlank { "image/*" }
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(Intent.createChooser(send, "分享图片"))
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun shareText(text: String): Boolean {
        if (text.isBlank()) return false
        return try {
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
            }
            startActivity(Intent.createChooser(send, "分享链接"))
            true
        } catch (_: Throwable) {
            false
        }
    }

    // ---------- 通知 / 防休眠 ----------

    private fun notificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "上传状态",
            NotificationManager.IMPORTANCE_LOW,
        ).apply { description = "图片上传进度与结果" }
        manager.createNotificationChannel(channel)
    }

    private fun notify(id: Int, title: String, body: String) {
        try {
            notificationChannel()
            val pi = PendingIntent.getActivity(
                this,
                0,
                Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_upload)
                .setContentTitle(title)
                .setContentText(body)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build()
            NotificationManagerCompat.from(this).notify(id, notification)
        } catch (_: Throwable) {
            // 通知失败不影响上传
        }
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 9001)
    }

    private fun setKeepScreenOn(on: Boolean) {
        runOnUiThread {
            if (on) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    private fun setCpuWakeLock(on: Boolean) {
        try {
            if (on) {
                if (wakeLock == null) {
                    val power = getSystemService(Context.POWER_SERVICE) as PowerManager
                    wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lty:upload")
                }
                if (wakeLock?.isHeld != true) {
                    wakeLock?.acquire(10 * 60 * 1000L)
                }
            } else {
                if (wakeLock?.isHeld == true) wakeLock?.release()
                wakeLock = null
            }
        } catch (_: Throwable) {
            // 忽略休眠锁失败
        }
    }

    companion object {
        private const val CHANNEL_ID = "lty_upload"
    }
}
