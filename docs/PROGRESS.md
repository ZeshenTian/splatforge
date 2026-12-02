# SplatForge 工程进度与踩坑笔记

## 2026-12-01｜物理引擎升级 & 4 套商业场景资产全适配（`assets_packaging` 分支）

- **适用前提**：Node `>= 22.13`、Rapier3D `0.19.0`、Spark `2.2.0`、Three `0.180.0`、macOS 无头 Chrome（Metal WebGL）。
- **原始证据指针**：
  - 成功提交：`617cdee`（行走物理与寻路升级）、`5277557`（裸 `.spz` 自动碰撞升级）
  - 验收结果：`local-only/.handoff/REPORT-physics-asset-adaptation.md`（单测 `39/39` PASS、8 组真实场景双模式 `8/8` PASS、5 个上架 ZIP `5/5` PASS）。

### 已解决的关键工程坑点与防再犯约束
1. **Worktree `node_modules` 软链切勿误提交**：
   - `.gitignore` 中的 `node_modules/` 带末尾斜杠只匹配目录，不匹配 symlink，因此 worktree 建软链复用主仓库依赖后，`git status` 会显示 `?? node_modules`。提交时严禁 `git add -A`，必须按路径精确 `git add`。
2. **重打包资产前先查现行目录与 ZIP 清单**：
   - 旧脚本 `local-only/_scripts_v2/package_v2.py` 仍停留在旧版布局（不含独立 `.spz` / `-collider.glb`、含 `quickstart-threejs.html`），与现行纯资产交付布局不一致；执行同步/重打包前务必先用 `ls` 与 `unzip -l` 对齐结构（当前同步脚本为 `local-only/_scripts_v2/sync_pack_v3.py`）。
3. **自动碰撞与资产几何防回归底线**：
   - `src/auto-collider.js` 仅允许对**多格障碍的自由外立面**做内收，单格薄墙内收会导致边界平面漏检（可用 `test/world-walker-scene.test.mjs` 的门框过梁单测守住）。
   - `WalkingWorld.floorAt` 在存在 `role === 'floor'` 网格时必须过滤非地面碰撞体，避免家具顶面被误判为地板；无 `role` 传入时保持旧行为向后兼容。
   - 斜坡街区边界围栏下沿需深埋至 `-0.60m`，避免上坡拐角水平射线从下方漏穿。

## 2026-12-02｜剥离编辑面板的手机只读展示页（`/walk/`）& 静态对象存储上线

- **适用前提**：Node `>= 22.13`、Spark `2.2.0`、Rapier3D `0.19.0`、GitHub Pages CDN（`Access-Control-Allow-Origin: *`）或兼容 S3/R2/OSS 的静态对象存储。
- **原始证据指针**：
  - 验收脚本与日志：`scripts/verify-walk-showcase.mjs`、`artifacts/last.log`（`45/45` 单测 PASS、手机真场景 E2E 全绿、`npm run verify` 全绿）。
  - 公网静态对象实测：`https://zeshentian.github.io/splatforge-worlds/tea-courtyard.world.zip`（HTTP `200`、`Access-Control-Allow-Origin: *`、`Content-Length: 29741665`）。
  - 公网只读样板链接：`https://zeshentian.github.io/splatforge/walk/?scene=tea-courtyard`（默认根路径 `/walk/` 直通茶院）。

### 关键经验与防回退护栏
1. **源码仓零商业资产污染**：`.world.zip` 通过 `scripts/publish-world.mjs` 发布至独立静态存储桶（默认 `ZeshenTian/splatforge-worlds` Release 对象 + Pages CDN，亦支持 S3/R2/OSS 直传），`splatforge` 主仓保持零大体积商业包入库。
2. **手机端内存峰值与帧率保护**：只读展示页加载预烘焙 `.world.zip` 时传入 `{ lod: true, raycastable: false, measure: false }` 并直接消费 `Uint8Array`，省去 200 万点逐点采样与重复 `ArrayBuffer` 拷贝；粗指针触屏设备默认启用自适应 `lodSplatCount` 上限与像素比保护。
3. **`walk.js` 构建路径与解码器相对路径对齐**：`dist/walk/index.html` 引用 `../walk.js`，保证打包产物与 `addons/libs/` 同处 `dist/` 根目录，`world.js` 内 `new URL('./addons/libs/', import.meta.url)` 在 Studio 与 `/walk/` 下零差异解析。
