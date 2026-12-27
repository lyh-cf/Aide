const rule = (name, from, to) => ({name, severity:'error', from, to})
module.exports = {
  forbidden: [
    rule('module-entry', {path:'^apps/server/src/modules/([^/]+)/'}, {
      path:'^apps/server/src/modules/', pathNot:'^apps/server/src/modules/($1/|[^/]+/index[.]ts$)'
    }),
    rule('outside-entry', {pathNot:'^apps/server/src/modules/'}, {
      path:'^apps/server/src/modules/', pathNot:'/index[.]ts$'
    }),
    rule('cycle', {}, {circular:true}),
    rule('route-db', {path:'/routes/'}, {path:'(^|/)(node:sqlite|better-sqlite3|drizzle-orm|db|storage)(/|[.]|$)'}),
    rule('host-subprocess-allowlist', {
      path:'^apps/server/src/',
      pathNot:'^apps/server/src/modules/(sandbox/container|attachments/image-input|attachments/inspect|memory/native-embed-client|browser/chromium)[.]ts$'
    }, {path:'(^|/)node:child_process$|^child_process$'}),
    rule('pi-isolation', {pathNot:'^apps/server/src/adapters/pi/'}, {path:'(^|/)(@earendil-works|@mariozechner)/pi-'}),
    rule('contracts-independent', {path:'^packages/contracts/'}, {path:'^apps/'}),
    rule('separate-clients', {path:'^apps/web/'}, {path:'^apps/server/'}),
    rule('separate-server', {path:'^apps/server/'}, {path:'^apps/web/'})
  ],
  options: {
    doNotFollow: {path:'node_modules'},
    exclude: {path:'/dist/'},
    tsPreCompilationDeps:true,
    enhancedResolveOptions:{exportsFields:['exports'],conditionNames:['types','import','default']}
  }
}
