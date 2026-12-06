# 图片工具集

面向普通用户的纯本地图片处理工具。两个模块：**按平台规格智能裁剪**、**压缩到指定体积**，都支持批量。

图片全程在浏览器内处理，不上传任何服务器——这不是技术妥协，而是核心卖点。用户要处理的往往是身份证、合同、聊天记录这类不愿意外传的东西。

## 功能

**智能裁剪**：7 个平台预设，每个直接绑定官方推荐像素，不用自己算长边——小红书 1080×1440、抖音 1080×1920、朋友圈 1080×1080、视频号 1080×1260、公众号首图 900×383、横图 1440×1080、宽屏 1920×1080。选中后下方显示一句说明（比如朋友圈单张根本不用裁）。支持拖拽平移、锚点缩放、旋转镜像、一键重置；尺寸档位只有「标准 / 高清 / 原图」；底色可选白、黑、透明（透明仅 PNG）。设置会记住，刷新不丢。

**压缩**：输入目标体积，先二分逼近画质（0.35–0.95，6 次迭代），画质压到底仍超标才降分辨率（×0.78，最多 6 轮）。

**批量**：一次选多张，逐张调整，一键打包下载。多张时导出为 zip——连续触发多个下载会被浏览器拦截，Safari 更是只给第一个。

**HEIC 直读**：iPhone 默认拍 HEIC，Chrome / Edge / Firefox 全都解不了。遇到 HEIC 文件时按需拉取 libheif（wasm，2MB），在浏览器内转成 JPEG 再进后续流程。平时不加载，普通用户感知不到。

**iOS 保存引导**：iOS Safari 里 `<a download>` 对图片无效，只会打开一个预览页，用户以为没保存成功。所以在 iOS 上不走下载，直接把成品摊开，提示「长按图片，选择存储到照片」；多张时提供翻页，逐张长按即可，也不打 zip（用户要的是相册里的图，不是压缩包）。

## 本地运行

必须通过 HTTP 打开，直接双击 `index.html` 会因 ES Module 的跨域限制而白屏。

站点挂在 `/image-toolkit/` 子路径下，所以本地也要从**父目录**起服务，路径才和线上一致：

```bash
cd D:/DevelopmentWorkspace/CodeFiles
python -m http.server 5173
```

然后访问 http://127.0.0.1:5173/image-toolkit/

生产代码全部使用相对路径引用资源，所以放到任意子路径都不用改代码。

## 测试

```bash
node tests/geometry.test.mjs   # 几何算法单元测试，零依赖
node tests/e2e.mjs             # 真实浏览器端到端，需要先启动本地服务
```

`e2e.mjs` 依赖 `puppeteer-core` 和本机已安装的 Chrome/Edge，仅开发时使用，不进产物：

```bash
npm install puppeteer-core --no-save
```

## 目录结构

```
index.html            应用外壳（顶栏 + 路由容器）
assets/styles.css     全部样式
assets/favicon.svg
src/main.js           hash 路由，负责挂载/销毁工具
src/core/             共享内核，与具体工具无关
  utils.js            格式化、下载、设备判断
  geometry.js         裁剪几何：cover 缩放、偏移夹紧、锚点缩放（纯函数）
  image-source.js     文件 / 拖拽 / 粘贴三种入口，支持多选
  renderer.js         变换绘制、导出渲染
  batch.js            批量项目模型与内存控制
  zip.js              零依赖 ZIP 打包（store 模式）
  heic.js             HEIC 解码（按需加载 libheif）
src/vendor/
  libheif.js          libheif 的 wasm bundle（2MB，内嵌 wasm，ESM）
src/ui/
  toast.js            提示条
  save-sheet.js       iOS 长按保存面板
  save.js             保存出口：桌面走下载，iOS 走保存面板
src/tools/            每个工具一个文件，导出 createXxxTool()
  crop.js
  compress.js
tests/
```

## 几个关键设计决策

**不做构建。** 产物就是源码，`git pull` 之后 Nginx 指向目录即可生效。没有构建失败、没有 node_modules、没有版本漂移。代价是本地预览必须走 HTTP。

**偏移量用归一化坐标。** `state.nx` 表示「图片中心偏离裁剪框中心多少个框宽」。好处是切换预览尺寸、切换导出分辨率、甚至切换比例时，构图自动保持一致，不需要任何单位换算。

**先压画质，再降尺寸。** 顺序反了会得到一张糊得没法看的图。压缩模块先二分逼近画质（0.35–0.95，6 次迭代），画质到底仍超标才缩分辨率（每次 ×0.78，最多 6 轮）。

**裁剪框不可拖动调整大小。** 比例由平台预设决定，用户只需要调整图片位置。放开自由裁剪，等于把最难的判断又还给了用户。

**批量时只保留缩略图和原始 Blob。** 9 张 12MP 手机照片如果全部解码常驻，光像素就要 430MB，手机浏览器必崩。所以每张图只永久保留 420px 缩略图（约 30KB），编辑时才临时解码 1600px 画布，导出时逐张解码 → 渲染 → 释放，峰值永远只有一张原图。

**批量导出打 zip，不是连续触发下载。** 连续触发多个 `<a download>` 时 Chrome 会弹「是否允许下载多个文件」，Safari 只给第一个。自己写 ZIP（store 模式，不压缩）比引一个库更可控，JPG/PNG 本身已是压缩格式，再 deflate 没收益。

**iOS 上不打 zip。** zip 在 iOS 只会存进「文件」App，而用户想要的是相册里的图。所以 iOS 直接给逐张的大图 + 长按提示，反而少一步。

**HEIC 解码库按需加载。** 2MB 的解码库只有真的遇到 HEIC 才拉，加载失败会重置 promise 允许重试。注意 `libheif.js` 导出的 `default` 是**工厂函数**，调用后才拿到含 `HeifDecoder` 的 Module——直接当模块用会得到一堆 `undefined`。

## 加一个新工具

1. 在 `src/tools/` 下新建文件，导出 `createXxxTool()`，返回 `{ root, destroy }`
2. `destroy` 里必须解绑所有挂在 `window` 上的监听（尤其 `paste`），否则切页后会叠加触发
3. 在 `src/main.js` 的 `ROUTES` 里注册
4. 在 `index.html` 的 `.tabs` 里加一个入口

共享逻辑优先放 `src/core/`，保持纯函数、不碰 DOM，这样能直接写单元测试。

## 部署

**线上地址：http://101.43.93.64/image-toolkit/**

静态站点，Nginx 直接托管目录，没有任何构建步骤。

| 项 | 值 |
|---|---|
| 服务器 | `101.43.93.64`（腾讯云轻量 · Ubuntu 26.04） |
| 登录 | `ubuntu@101.43.93.64`，密钥 `~/.ssh/dev_server_ed25519` |
| 站点目录 | `/var/www/image-toolkit` |
| 访问路径 | `/image-toolkit/`（根路径 302 跳过来，留给以后的其他项目） |
| Nginx 配置 | `/etc/nginx/sites-available/image-toolkit`（仓库内副本：`deploy/nginx.conf`） |
| 仓库 | https://github.com/gcq2026/image-toolkit |

更新线上版本：

```bash
./deploy.sh
```

脚本做三件事：tar 直传源码并原子替换目录、同步 `deploy/nginx.conf`、校验通过后 reload Nginx。配置校验失败会自动回滚，不会把站点搞挂。

**以后加第二个项目**：在 `deploy/nginx.conf` 里再加一个 `location /xxx/ { root /var/www; }`，把根路径的 302 换成导航页即可，不用动现有项目。

### 后续要做的

- **域名**：现在只能用 IP 访问。绑定域名后改 `server_name`，再用 certbot 签 HTTPS
- **HTTPS**：IP 无法签发证书，必须等域名

