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
