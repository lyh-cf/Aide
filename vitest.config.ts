// Leave CPU time for the native embedding, media and Docker processes measured by the integration suites.
export default { test: { include: ['**/*.test.ts'], maxWorkers: 4 } }
