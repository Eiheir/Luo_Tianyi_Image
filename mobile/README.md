# 洛佬の美图 · Android 远程图床管理器

Flutter Android 客户端，是 `manager/` Web 桌面管理器的移动端远程版本。

核心约束：**不建立本地图库、不读取本地图片目录**。图片列表/缩略图/统计来自远程 CDN manifest，所有写操作直接通过 GitHub Git Data API 提交到仓库；只有设置和临时图片缓存落在本机。

## 数据流

```
Flutter Android
  ├─ 读：https://img.xinchengp.cn/manifest.json + /thumbs + /large
  ├─ 写：GitHub REST / Git Data API（blob → tree → commit → ref）
  └─ Token：Android Keystore（flutter_secure_storage）
```

- 默认仓库：`Eiheir/Luo_Tianyi_Image@main`，图片目录 `LTYpicture/`
- 默认 CDN：`https://img.xinchengp.cn`
- 浏览/复制链接不需要 Token
- 上传、移动、删除、恢复、查重清理需要 GitHub Token（Fine-grained，Contents = Read and write）

## 已实现

- 远程图库：manifest 清单、CDN 缩略图、搜索、分类筛选、按目录/序号/体积排序
- 缩略图策略参考画廊：只用清单 640 WebP；15 秒超时纳入自动重连，退避 1.2s / 3s / 7s；超过 512KB 且没有缩略图的图片不回退原图
- 大图预览：先显示缩略图，再后台替换 `large`；原图只用于打开/下载。PageView + InteractiveViewer 双指缩放，信息面板可复制缩略图 / 高清 / 原图 URL
- 链接：jsDelivr / CDN / Fastly / Cloudflare / Gcore / Raw，纯链接 / Markdown / HTML / BBCode
- 上传：手机文件选择、自动分类、表情包主题、格式转换、质量、EXIF 剥离、提交说明、完全重复跳过（Git blob SHA）
- 批量移动分类、移入远程回收站、恢复/彻底删除（`.lty-trash/<批次>/`）
- 查重：清单 hash 精确重复；CDN 缩略图 dHash 相似检测（阈值 7）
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

`pubspec.yaml` 的 `version: 1.0.1+10001`，versionCode = `MAJOR*10000 + MINOR*100 + PATCH`。

## 与桌面版的差异 / 后续

- 远程 manifest 不含文件修改时间，因此统计页不提供按月时间趋势。
- 查重目前实现“精确重复 + dHash 相似”；桌面版的跨方向裁切 NCC、同图异字等高级通道尚未移植。
- 旋转、格式转换、顺序拖拽、编号规整等写操作尚未进入 Android UI；底层 Git 批量改名/移动已具备。
- release APK 当前使用 Flutter 默认 debug 签名，适合个人侧载；上架需配置正式 keystore。
