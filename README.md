# WebM2GIF

完全运行在浏览器本地的 WebM 批量转 GIF 工具，可直接部署到 Cloudflare Pages。

## 本地开发

```bash
npm install
npm run dev
```

## Cloudflare Pages

- 构建命令：`npm run build`
- 输出目录：`dist`
- Node.js 版本：`22` 或更高

项目不需要 Worker、Pages Functions、数据库或对象存储。视频解码、GIF 编码和 ZIP 打包均在浏览器内完成。
