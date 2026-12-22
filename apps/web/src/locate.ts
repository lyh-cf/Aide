/** 跳转到某一轮或某张卡片后短暂高亮一次，提示落点；鼠标点击不留描边，键盘焦点另有描边。 */
export function flash(el: HTMLElement) {
  el.classList.remove('located')
  void el.offsetWidth
  el.classList.add('located')
  el.addEventListener('animationend', () => el.classList.remove('located'), { once: true })
}

export function openDelegation(id: string) {
  window.dispatchEvent(
    new CustomEvent('aide:view', {
      detail: { view: '委托与产物', target: 'delegation-' + id },
    }),
  )
}
