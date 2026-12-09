# 洛佬の美图 · Android 远程图床管理器

Flutter Android 客户端，是 `manager/` Web 桌面管理器的移动端远程版本。

核心约束：**不建立本地图库、不读取本地图片目录**。图片列表/缩略图/统计来自远程 CDN manifest，所有写操作直接通过 GitHub Git Data API 提交到仓库；本机只保存设置、manifest 离线缓存、收藏/最近浏览、dHash 指纹和临时图片。

## 数据流

```
Flutter Android
  ├─ 读：设置页填写的 CDN /manifest.json + /thumbs + /large
  ├─ 写：GitHub REST / Git Data API（blob → tree → commit → ref）
  └─ Token：Android Keystore（flutter_secure_storage）
```

- **不预置任何图床信息**：首次启动需在设置页填写仓库 owner、仓库名、分支、图片目录，以及 CDN 基础地址或 Manifest URL
- 浏览/复制链接不需要 Token
- 上传、移动、删除、恢复、查重清理需要 GitHub Token（Fine-grained，Contents = Read and write）

## 已实现

- 远程图库：manifest 清单、CDN 缩略图、搜索、分类/主题/格式/体积/宽度筛选、收藏、最近浏览、按目录/序号/体积/分辨率排序
- 离线优先：manifest 落本地缓存，启动先展示缓存再后台条件刷新；断网时保留上次成功数据并标记“离线缓存”
- 缩略图策略参考画廊：只用清单 640 WebP；15 秒超时纳入自动重连，退避 1.2s / 3s / 7s；超过 512KB 且没有缩略图的图片不回退原图
- 大图预览：先显示缩略图，再后台替换 `large`；原图只用于打开/下载。PageView + InteractiveViewer 双指缩放，相邻页预加载，全屏沉浸、下滑关闭、幻灯片（顺序/随机）
- 图片操作：收藏、找相似（复用 dHash 指纹缓存）、分享图片/链接、设为壁纸/锁屏、保存到相册、移动分类、移入回收站
- 链接：jsDelivr / CDN / Fastly / Cloudflare / Gcore / Raw，纯链接 / Markdown / HTML / BBCode；记住最近线路
- 上传：相册选择、URL 批量导入、系统分享图片/链接入队、快速模式、自动分类、表情包主题、格式转换、质量、EXIF 剥离、完全重复跳过、近似重复提醒、分块提交、单张重试、后台上传通知与防休眠
- 整理：编号规整（单目录/全部分类，最小改动填空位）、拖拽手动排序（保留空洞）、旋转已有图片（90°/180°/270°，方向变化自动归类并重新编号）
- 批量移动分类、移入远程回收站、恢复/彻底删除（`.lty-trash/<批次>/`）
- 查重：清单 hash 精确重复；CDN 缩略图 dHash 相似检测（阈值 7），指纹按内容 hash 缓存
- 统计：分类/格式数量与体积、编号使用情况；配置 Token 后显示最近 GitHub 提交
- 设置：仓库/分支/CDN/manifest/图片目录、Token 安全存储、连接测试（清单 + GitHub 权限）

## 构建

环境（参考 `W:\Web\tools\todo`）：

```bat
set GRADLE_USER_HOME=D:\AndroidDev\gradle-home
set TMP=D:\AndroidDev\tmp
set TEMP=D:\AndroidDev\tmp
set FLUTTER_STORAGE_BASE_URL=https://storage.flutter-io.cn
set PUB_HOSTED_URL=https://pub.flutter-io.cn
```

```bat
cd mobile
flutter pub get
flutter analyze
flutter test
flutter build apk --release --target-platform android-arm64
```

产物：`build/app/outputs/flutter-apk/app-release.apk`（约 20 MB，arm64）。

> ⚠️ 本仓库路径包含中文（`洛佬の美图`），AGP/Kotlin/AOT 在 Windows 上会因非 ASCII 路径失败。
> 已在 `android/gradle.properties` 加 `android.overridePathCheck=true`，但 AOT/Kotlin 仍可能报错。
> 稳妥做法：把 `mobile/` 复制到 ASCII 路径（如 `D:\AndroidDev\lty_mobile_build`）再构建，产物拷回。

## 版本

`pubspec.yaml` 的 `version: 1.1.0+10100`，versionCode = `MAJOR*10000 + MINOR*100 + PATCH`。

## 与桌面版的差异 / 后续

- 远程 manifest 不含文件修改时间，因此统计页不提供按月时间趋势。
- 查重目前实现“精确重复 + dHash 相似”；桌面版的跨方向裁切 NCC、同图异字等高级通道尚未移植。
- 已有图片的格式转换尚未进入 UI（上传时的转换已支持）；桌面端的跨目录规整/撤销、镜像 EXIF 旋转仍需桌面处理。
- 旋转会用 Android 原生编码重新压缩并剥离 EXIF，无法保留 ICC 色彩配置；动图、AVIF、镜像 EXIF 和超过 24 MP 的图片会拒绝并提示用桌面端。
- 旋转/改名后 CDN manifest 与缩略图要等 GitHub Actions 重新部署，期间用 raw 原图 + 版本参数预览。
- release APK 当前使用 Flutter 默认 debug 签名，适合个人侧载；上架需配置正式 keystore。
