import { inputHint, meshWorldHint } from './files.js';

// Keep the original file and object names in world bundles regardless of UI language.
const english = {
  流畅: 'Smooth',
  清晰: 'Sharp',
  切换渲染画质: 'Switch render quality',
  显示碰撞轮廓: 'Show collision outline',
  隐藏碰撞轮廓: 'Hide collision outline',
  '已导出物体文件': 'Object file exported.',
  '未能自动识别地面，请点「微调」放平或补地。': 'Could not find a floor. Use Fix & Adjust to level or add one.',
  '已导出地面、墙和出生点': 'Exported ground, walls and spawn.',
  已复制接入代码: 'Copied the integration example.',
  已保存回原文件: 'Saved back to file.',
  未能保存回原文件: 'Could not save back to file.',
  本地验收连接已关闭: 'The local review session is closed.',
  未能读取验收世界: 'Could not read the world being reviewed.',
  '山影展廊.ply': 'Mountain Mural Gallery.ply',
  '斜坡扫描.ply': 'Tilted Scan.ply',
  可漫游: 'Ready to walk',
  待校准地面: 'Needs leveling',
  三点校平中: 'Leveling floor',
  两点定尺中: 'Measuring scale',
  '在场景中依次点选已知距离的两个点（Esc 取消）': 'Click two points a known distance apart (Esc to cancel).',
  '已选 1 / 2 个标尺点': 'Picked 1 / 2 scale points.',
  '当前测量 ': 'Measured distance: ',
  '两点过近，请重新选择参考点。': 'The points are too close. Choose two new reference points.',
  '请输入大于 0 的实际距离。': 'Enter a real distance greater than 0.',
  已按实际距离校准比例: 'Scale calibrated to the real distance.',
  漫游中: 'Walking',
  自由飞行: 'Free flight',
  幽灵模式: 'Ghost mode',
  选择边界或物件: 'Select a boundary or prop',
  切换到第一人称: 'Switch to first person',
  切换到第三人称: 'Switch to third person',
  切换到室内视角: 'Switch to interior',
  切换到外部总览: 'Switch to exterior',
  返回步行点: 'Return to ground',
  '正在载入世界…': 'Loading world…',
  '当前视角尚未显示场景，请转动视角或返回准备。': 'No scene is visible from this view yet. Turn the camera or return to setup.',
  '正在打包世界包…': 'Bundling world…',
  '点云过稀疏，未能自动生成可行走地面': 'Scan is too sparse to auto-build a walkable floor.',
  模型地面: 'Model floor',
  模型边界: 'Model walls',
  未能载入场景: 'Could not open this world.',
  请点击可行走的地面区域: 'Click a walkable floor area.',
  '目标过远或被阻挡，请选择附近地面': 'Destination is too far or blocked. Choose a nearby spot.',
  '此处没有可用表面，请点选清晰的地板位置': 'No surface detected here. Click a visible spot on the floor.',
  '地面已校平，可添加墙体': 'Floor leveled. You can now add walls.',
  '在地板上依次点选 3 个分散的位置（Esc 取消）': 'Click 3 spread-out points on the floor (Esc to cancel).',
  '已导出世界包，下次拖入即可直接漫游': 'Bundle exported. Drop the ZIP anytime to walk.',
  'WASD 飞行 · E 上升 · Q 下降 · Shift 加速': 'WASD to fly · E up · Q down · Shift to boost',
  'WASD 行走 · 拖动环视 · 点击地面自动前往': 'WASD to move · drag to look · click floor to walk',
  '没有足够的站立空间，请调整地面和墙体': 'Not enough room to stand. Adjust the floor or walls.',
  请先添加可行走的地面: 'Add a walkable floor first.',
  请先添加可行走地面再导出: 'Add a walkable floor before exporting.',
  '物件请使用 GLB 文件': 'Choose a GLB file for the prop.',
  世界包变换矩阵无效: 'Invalid world transform.',
  '请将纹理和缓冲数据嵌入 GLB 文件': 'Embed the textures and buffers in the GLB file.',
  '世界包缺少 world.json': 'The bundle is missing world.json.',
  不支持的世界包版本: 'Unsupported bundle version.',
  '这个 PLY 缺少高斯点属性，请导出 3DGS PLY 或 SPZ。': 'This PLY lacks Gaussian splat properties. Export a 3DGS PLY or SPZ.',
  [meshWorldHint]: 'SplatForge opens .spz, .ply, .splat, .ksplat and .sog Gaussian scans, .world.zip scenes and .object.zip objects. Export a Gaussian scan from the source project, or use Place prop to add a GLB.',
  [inputHint]: 'Choose one .spz, .ply, .splat, .ksplat or .sog scan, a .world.zip scene or an .object.zip object.',
  'SPLAT 文件不完整，每个高斯点应占 32 字节。': 'Incomplete SPLAT file. Each Gaussian record requires 32 bytes.',
  'SPZ 文件头无效或文件已截断，请重新导出或下载。': 'Invalid or truncated SPZ file. Export or download it again.',
  文件中没有有效的三维坐标: 'The file contains no valid 3D coordinates.',
  '三点过近或共线，请重新选择。': 'Choose three points farther apart and not on a single line.',
  '碰撞模型为空，无法创建步行角色': 'The collision mesh is empty.',
  出生点被障碍物占用: 'The starting point is blocked.',
  '没有找到可安全站立的地面，请检查这个世界的碰撞模型。': 'No safe starting point found. Check the collision surfaces.',
  '无法找到安全落脚点，请重新进入这个世界': 'No safe footing found. Reopen this world.',
  '正在连接静态存储…': 'Connecting to storage…',
  '正在下载 3D 空间…': 'Downloading 3D space…',
  '正在解析点云与物理碰撞…': 'Preparing splats & collision…',
  '正在进入出生点…': 'Entering starting view…',
  '空间加载失败，请检查网络或用系统浏览器重试': 'Could not load this 3D space. Check your connection or open in Safari / Chrome.',
  '画质：自动': 'Auto',
  '画质：流畅': 'Smooth',
  '画质：高清': 'HD',
  已回到起点: 'Returned to start',
};

let en = false;
try {
  en = localStorage.getItem('walker-language') === 'en';
} catch {}

export function t(text) {
  if (!en) return text;
  if (english[text]) return english[text];
  return text
    .replace(/^缺少关联文件：/, 'Missing resource: ')
    .replace(/^世界包缺少 /, 'Missing from bundle: ')
    .replace(/^已选 (\d) \/ 3 个地面参考点$/, 'Picked $1 / 3 floor points')
    .replace(/^地面 (\d+)$/, 'Floor $1')
    .replace(/^墙体 (\d+)$/, 'Wall $1');
}

export function refreshLanguage() {
  document.documentElement.lang = en ? 'en' : 'zh-CN';
  document.title = en ? 'SplatForge · 3DGS Physics Walkthrough' : 'SplatForge · 3DGS 物理漫游';
  for (const el of document.querySelectorAll('[data-en]')) el.textContent = en ? el.dataset.en : el.dataset.zh;
  for (const el of document.querySelectorAll('[data-aria-en]'))
    el.setAttribute('aria-label', en ? el.dataset.ariaEn : el.dataset.ariaZh);
  for (const el of document.querySelectorAll('[data-title-en]'))
    el.title = en ? el.dataset.titleEn : el.dataset.titleZh;
  const toggle = document.getElementById('language');
  toggle.textContent = en ? '中文' : 'EN';
  toggle.setAttribute('aria-label', en ? '切换为中文' : 'Switch to English');
}

export function setLanguage(isEn, { persist = false } = {}) {
  en = Boolean(isEn);
  if (persist) {
    try {
      localStorage.setItem('walker-language', en ? 'en' : 'zh');
    } catch {}
  }
  refreshLanguage();
}

export function switchLanguage() {
  setLanguage(!en, { persist: true });
}
