# rsp 多平台操控适配矩阵

证据基线：crossdesk-mcp（GPL-3.0-only，**只借思路·净室重写**）、billd-desk（MIT，可抄须留版权）、billd-desk-flutter（**纯文档仓库，无源码**）、minirtc readme（LGPL-3.0）。
路径前缀：**CD**=research/crossdesk/crossdesk-mcp；**BD**=research/billd-desk/billd-desk-main；**BF**=research/billd-desk-flutter/billd-desk-flutter-main。

## 一、结论速览
- **控制端**：短期即覆盖 **6 平台**——Win/mac/Linux 跑 Node workbench；Web/iOS/Android 用浏览器查看器（MJPEG+WebCodecs），零安装。
- **被控端**：短期 **2**（Windows 已实现、macOS 桥进行中）→ 中期 **4**（+Linux X11/headless、Android）→ 远期 **5**（+HarmonyOS PC）。
- **永久缺口**：iOS 被控全行业无解；Web 被控仅观看（浏览器无注入 API）。远期平台覆盖 7/7，但这两项功能残缺。
- **最大障碍 Top3**：① iOS 无公开注入 API；② Android 无人值守（MediaProjection 每次同意+前台服务+厂商杀后台）；③ HarmonyOS system_basic 签名 ACL 门槛。

## 二、适配矩阵（核心）

| 平台 | 被控 | 控制 | 推荐被控路线（采集+编码+注入） | 借鉴来源 | 改造量 | 关键障碍 |
|---|---|---|---|---|---|---|
| **Windows** | ✅已实现 | ✅ | ddagrab/DXGI→WGC→GDI + nvenc/d3d12va/vulkan/mf/libx264 + SendInput；无人值守=SYSTEM 服务+会话 helper+usbmmidd 虚拟屏 | crossdesk 思路净室 | 基线 S／无人值守 M | UAC/UIPI、登录前会话切换、安全桌面 |
| **macOS** | 🔨进行中 | ✅ | 短期 ffmpeg avfoundation+videotoolbox 桥；中期 SCK(14+)+VideoToolbox+CGEvent | crossdesk 思路；BD libnut-darwin MIT 可抄 | 桥 S／原生 M | TCC 录屏+辅助功能；登录窗采集受限 |
| **Linux** | ⭕可行 | ✅ | X11：XGetImage/XShm+XTest+ffmpeg vaapi/nvenc/libx264；headless Xvfb+Xfce；Wayland：portal ScreenCast/PipeWire+RemoteDesktop | crossdesk 思路；BD libnut-linux MIT 可抄 | X11 M／headless S／Wayland L | Wayland compositor 碎片+授权弹窗 |
| **Android** | ⭕需新 app | ✅浏览器 | MediaProjection+MediaCodec H.264+AccessibilityService（免 root）；Shizuku/ADB 备选 | 通用公开 API（两项目均无开源被控码） | L | 每会话同意+前台服务；厂商杀后台 |
| **iOS** | ❌无解 | ✅浏览器 | —（ReplayKit 仅采集且需手动启广播；无公开注入 API） | — | 不可行 | 沙盒+无注入 API |
| **HarmonyOS** | ⚠️仅 PC/2in1 | ✅浏览器 | OH_AVScreenCapture+OpenH264（无硬编）+OH_Input 注入 | crossdesk 鸿蒙 PC 思路净室 | L | CONTROL_DEVICE/CUSTOM_SCREEN_RECORDING 均 system_basic，需华为签名 ACL |
| **Web** | 👁仅观看 | ✅天然 | getDisplayMedia+WebCodecs 编码推流可；无注入 API→操控不可行 | BD web 仅观看先例 | 观看 M／操控❌ | 浏览器无注入 API |

## 三、逐平台源码证据
**Windows**：采集梯子 DXGI→WGC→GDI（CD/apps/desktop/src/platform/windows/config_center.cpp:127）；WGC 需 Win10 18362+（screen_capturer_wgc.cpp:87）、D3D11 帧池（wgc_session_impl.cpp:173）。服务：SYSTEM service_host.cpp + 每会话 session_helper_main.cpp，WTSQueryUserToken+CreateProcessAsUserW（service_host.cpp:1891,1917,2020）；Winlogon 桌面（service_host.cpp:569,1642）；OpenInputDesktop/SetThreadDesktop（interactive_desktop.h:97,146）；SendInput（session_helper_main.cpp:950,978,1358）；RDP 交接（rdp_session_handoff.cpp:62）。虚拟屏=Amyuni usbmmidd_v2（usbmmidd_policy.h:19-23），无显示器自动附加（screen_capturer_win.cpp:875-932）。编码（minirtc）：NVENC+CUDA／WMF-MFT／OpenH264，AV1=SVT-AV1；**无 AMF/QSV**。

**macOS**：仅 SCK（screen_capturer_factory.cpp:7），需 14+（screen_capturer_sck_impl.mm:144）。CGEvent 注入（macos/input/mouse/mouse_controller.cpp:71,242；keyboard_capturer.cpp:318,375）。TCC（mac_permission_runtime.mm:44-79：CGPreflightScreenCaptureAccess/AXIsProcessTrustedWithOptions/CGRequestScreenCaptureAccess）；tccutil reset（mac_permission_migration.mm:51-57,128）。编码 VideoToolbox/OpenH264。

**Linux**：X11 XGetImage（screen_capturer_x11.cpp:395,562，**无 XShm**）；XTest（mouse_controller.cpp:95,212,220；keyboard_capturer.cpp:390）。Wayland portal：ScreenCast→PipeWire（screen_capturer_wayland_portal.cpp:23-36）；RemoteDesktop NotifyKeyboardKeycode（keyboard_capturer_wayland.cpp:668）、NotifyPointerMotionAbsolute（mouse_controller_wayland.cpp:1008）、NotifyPointerButton(:1143)；共享会话 wayland_portal_shared.h:2-3；**无 uinput/libei**。DRM 直采（screen_capturer_drm.cpp:191,453）；NVIDIA EGL/GLX（cuda_graphics.cpp:69-90）。headless：Xvfb 探测（headless_session.cpp:524）、Xfce deb(:529-530)、默认 1920x1080(:609-611)。编码 x86-64 NVENC+CUDA/OpenH264/SVT-AV1，arm64 仅 OpenH264，**无 VAAPI**。

**Android/iOS（crossdesk 均仅控制端）**：apps/android/README.md:5（API26+ arm64，MediaCodec 仅解码）；apps/ios/README.md:7 + CrossDeskRTCBridge.mm:1296「controller-only」；README_ZH.md:299,307 明示不能作被控。

**HarmonyOS**：OH_AVScreenCapture（apps/harmony/native/capture.cpp:21,84-111）；OH_Input_InjectKeyEvent（native/input.cpp:33）、OH_Input_InjectMouseEvent(:57)；链接 native_avscreen_capture（desktop-port/CMakeLists.txt:49）；权限表 desktop-port/README.md:103-104。

**billd-desk**：desktopCapturer（BD/electron-main/index.ts:1100）+nut-js(:22)，libnut 三平台原生后端（pnpm-lock.yaml:1931-1941）；平台分支仅 log(:31-39)。README.md:147-163 支持矩阵、:130 安卓被控 Pro 专属、:133 无人值守 Pro 专属；web 仅 getUserMedia（src/views/remote/index.vue:706）。BF 纯文档：技术架构.md:18-24 提 AccessibilityService，README.md:48-72 称 Android11-15 被控「已支持」但仓库无码。

## 四、专题问答
1. **iOS 被控是否全行业无解？是**（App Store 生态内）。ReplayKit 仅采集、需用户每次手动启动广播、不能后台常驻；iOS 无公开触控/键盘注入 API（无 AccessibilityService 等价物）。crossdesk 明示仅控制（README_ZH.md:299+Bridge.mm:1296），billd iOS 未勾选。越狱/私有 API 另论。
2. **Android 最省事路线**：MediaProjection+MediaCodec+AccessibilityService（dispatchGesture），免 root、用户开一次无障碍。无人值守难：Android14+ MediaProjection 每会话需同意+前台服务，厂商杀后台。Shizuku/ADB（shell input/sendevent）注入更强但需无线调试激活或 root，不宜大众分发。两项目均无开源被控码可抄（billd Pro 闭源、BF 仅文档）→全新 Kotlin app+RSP/1，量 L。
3. **Wayland vs X11**：X11 直采直注成熟（XGetImage/XShm+XTest），服务器 headless 用 Xvfb+Xfce（crossdesk 有完整方案）。Wayland 设计上禁直采/直注，唯 xdg-desktop-portal ScreenCast(PipeWire)+RemoteDesktop，依赖 compositor（GNOME/KDE/wlroots 各异）且每会话授权弹窗；libei/uinput 为备选但 crossdesk 未用。策略：先 X11/headless，Wayland 走 portal 净室，远期跟 libei。
4. **macOS TCC 与无人值守**：录屏+辅助功能双授权，首次需用户点选；授权随代码签名持久、重启免重授→无人值守可行，企业可 MDM PPPC 预授。SCK 需 14+；登录窗/锁屏采集受限（SCK 抓不到 loginwindow，需 CGDisplayStream 兜底或接受限制）。
5. **Windows 登录前/UAC**：SYSTEM 服务+WTSQueryUserToken/CreateProcessAsUserW 每会话派生 helper，OpenInputDesktop/SetThreadDesktop 跟随输入桌面（含 Winlogon 安全桌面），SYSTEM 身份 SendInput 可跨 UIPI 注入提权进程。crossdesk 全套实现可借思路；rsp 已有 SendInput helper，补服务+会话切换为 M。无头用 usbmmidd 虚拟屏。
6. **浏览器查看器兼容性**：MJPEG（<img> multipart）全兼容兜底；WebCodecs H.264：Chrome/Edge/Android WebView 94+、Safari/iOS 16.4+、Firefox 支持较晚(130+)。iOS Safari 16.4+ 可硬解 H.264，旧版回退 MJPEG→iOS/Android 浏览器控制端短期可用、零安装。

## 五、优先级路线图
- **P0 macOS 被控桥**（进行中，S）——补齐桌面三平台。
- **P1 Linux X11+headless**（M）——服务器价值高，libnut-linux MIT 可直接抄。
- **P2 Android 被控**（L）——移动需求大但需全新 app。
- **P3 Windows 无人值守**（M）——SYSTEM 服务跨 UAC/登录前。
- **P4 Linux Wayland**（L）——portal 碎片化。
- **P5 HarmonyOS PC**（L）——签名 ACL 门槛+生态小。
- **不做**：iOS 被控、Web 操控（平台硬限制）。

## 六、许可证纪律
crossdesk GPL-3.0-only **只借思路净室重写，禁抄码**；minirtc LGPL-3.0 静态链接有 copyleft 风险，rsp 用独立进程 FFmpeg(LGPL)规避；billd MIT 可抄留版权（libnut 后端、Electron 采集/注入胶水）；usbmmidd 为 Amyuni 捆绑驱动，**许可需单独核实**再分发。