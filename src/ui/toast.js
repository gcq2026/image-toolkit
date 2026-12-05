/** 轻量提示条。整个应用共用同一个节点，避免堆叠。 */

let timer = 0;

export function toast(message, duration = 2400) {
  const node = document.getElementById('toast');
  if (!node) return;

  node.textContent = message;
  node.classList.add('on');

  clearTimeout(timer);
  timer = setTimeout(() => node.classList.remove('on'), duration);
}
