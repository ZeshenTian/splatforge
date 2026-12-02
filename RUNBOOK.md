# SplatForge 运行与上线手册 (RUNBOOK)

## 1. 环境与本地启动
- **Node 版本**：`>= 22.13`
- **安装依赖**：`npm ci`
- **启动本地服务**：`npm run dev`（默认端口 `http://127.0.0.1:5173/`）
  - 完整编辑器 Studio：`http://127.0.0.1:5173/`
  - 买家手机只读展示页：`http://127.0.0.1:5173/walk/`（支持 `?scene=<slug>` 或 `?src=<url>`）

## 2. 构建与自动化测试
- **静态构建**：`npm run build`（产物输出至 `dist/`，含 `dist/walk/index.html`）
- **单元测试**：`npm test`
- **编辑器全流程回归**：`npm run verify`
- **手机只读展示页实景验收**：`node scripts/verify-walk-showcase.mjs`

## 3. 发布 `.world.zip` 生成买家公网漫游链接
默认上传至独立静态对象存储桶（`ZeshenTian/splatforge-worlds` + GitHub Pages CDN，零源码仓污染、自动附带跨域头与字节长度）：

```sh
npm run publish-world -- /path/to/tea-courtyard.world.zip --slug tea-courtyard --title-zh "古风茶院" --title-en "Tea Courtyard"
```

如需免 VPN 中国大陆直连（阿里云 ESA Pages + 阿里云 OSS 中国香港桶，免备案、免自有域名）：
- 在 `~/.config/ai-keys/keys.env` 配置：`SPLATFORGE_OSS_BUCKET`、`SPLATFORGE_OSS_ACCESS_KEY_ID`、`SPLATFORGE_OSS_ACCESS_KEY_SECRET`（可选 `SPLATFORGE_OSS_ENDPOINT=https://oss-cn-hongkong.aliyuncs.com`、`SPLATFORGE_VIEWER_URL=https://<esa默认域名>/walk/`），通过 `~/.local/bin/with-ai-keys npm run publish-world -- ...` 上传。
- ESA Pages 构建环境变量填入 `SPLATFORGE_PUBLIC_BASE_URL=https://<bucket>.oss-cn-hongkong.aliyuncs.com`，根路径 `/walk/` 即默认从香港 OSS 拉取场景包。

如需切换至 Cloudflare R2 / AWS S3：
- `SPLATFORGE_S3_ENDPOINT`、`SPLATFORGE_S3_BUCKET`、`SPLATFORGE_S3_ACCESS_KEY_ID`、`SPLATFORGE_S3_SECRET_ACCESS_KEY`、`SPLATFORGE_PUBLIC_BASE_URL`
