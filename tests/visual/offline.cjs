'use strict'
// Loaded into Electron's main process before the app: names outside this computer do not resolve.
const dns = require('node:dns')
const local = host => !host || ['localhost', '127.0.0.1', '::1'].includes(host)
const refuse = host => Object.assign(new Error(`tests/visual keeps ${host} unreachable`), { code: 'ENOTFOUND', hostname: host })
const lookup = dns.lookup
dns.lookup = (host, options, done = options) => (local(host) ? lookup(host, options, done) : process.nextTick(done, refuse(host)))
const promised = dns.promises.lookup
dns.promises.lookup = (host, options) => (local(host) ? promised(host, options) : Promise.reject(refuse(host)))
