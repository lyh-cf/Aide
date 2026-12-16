const nativeFetch = window.fetch.bind(window)

window.fetch = async (input, init) => {
  const response = await nativeFetch(input, init)
  if (response.status === 401) {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const url = new URL(raw, window.location.href)
    if (url.pathname.startsWith('/api/private/')) {
      window.dispatchEvent(
        new CustomEvent('aide:unauthorized', {
          detail: '登录已过期，请重新登录',
        }),
      )
    }
  }
  return response
}
