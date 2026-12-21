export const api = '/api/private/chat'
export function notifyExpiredSession() {
  window.dispatchEvent(
    new CustomEvent('aide:unauthorized', {
      detail: '登录已过期，请重新登录',
    }),
  )
}

