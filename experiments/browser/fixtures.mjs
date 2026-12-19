export const origin = 'https://aide-fixture.invalid'
export const headline = '周六自然馆延长开放至二十点'

const shell = (script) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>合成公告</title></head>
<body><main></main><script>${script}</script></body></html>`

export const pages = new Map([
  ['static', `<main><article>${headline}</article></main>`],
  ['dynamic', shell(`
    fetch('/notice.json').then(response => response.json()).then(({ title }) => {
      const article = document.createElement('article')
      article.textContent = title
      document.querySelector('main').append(article)
    })
  `)],
  ['empty', '<main><article style="height:30px">   </article></main>'],
  ['exact', `<main><article>${'乙'.repeat(8000)}</article></main>`],
  ['long', shell(`
    const article = document.createElement('article')
    article.innerHTML = '<span hidden>隐藏样本</span>' + '甲'.repeat(7999) + '🌿末尾'
    document.querySelector('main').append(article)
  `)],
  ['waiting', shell(`
    document.body.dataset.previous = localStorage.getItem('sample') ?? '独立存储'
    localStorage.setItem('sample', '仅本任务')
    document.body.dataset.ready = 'yes'
  `)],
  ['delayed', shell(`
    window.addEventListener('publish', () => {
      const article = document.createElement('article')
      article.textContent = '展览预约将在周五开放'
      document.querySelector('main').append(article)
    }, { once: true })
    document.body.dataset.ready = 'yes'
  `)],
  ['storage', shell(`
    const article = document.createElement('article')
    article.textContent = localStorage.getItem('sample') ?? '独立存储'
    document.querySelector('main').append(article)
  `)],
  ['blocked', shell(`
    Promise.allSettled([fetch('/other.json'), fetch('/notice.json', { method: 'POST' })]).then(results => {
      const article = document.createElement('article')
      article.textContent = results.map(item => item.status).join(',')
      document.querySelector('main').append(article)
    })
  `)],
])
