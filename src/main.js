/**
 * 应用入口：极简 hash 路由 + 工具挂载。
 * 不引入框架，是因为整个应用只有几个页面，状态都局限在单个工具内部，
 * 加一层框架只会增加构建步骤和心智负担。
 */

import { createCropTool } from './tools/crop.js';
import { createCompressTool } from './tools/compress.js';

const ROUTES = {
  crop: { title: '智能裁剪', create: createCropTool },
  compress: { title: '压缩', create: createCompressTool },
};

const app = document.getElementById('app');
const tabs = document.getElementById('tabs');

let active = null;

function readRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  return Object.hasOwn(ROUTES, hash) ? hash : 'crop';
}

function mount(route) {
  if (active) {
    active.destroy();
    active = null;
  }

  app.replaceChildren();
  const tool = ROUTES[route].create();
  app.appendChild(tool.root);
  active = tool;

  tabs.querySelectorAll('a').forEach((a) => {
    a.classList.toggle('on', a.dataset.route === route);
  });
  document.title = `${ROUTES[route].title} · 图片工具集`;
}

window.addEventListener('hashchange', () => mount(readRoute()));

const initial = readRoute();
if (!location.hash) history.replaceState(null, '', `#/${initial}`);
mount(initial);
