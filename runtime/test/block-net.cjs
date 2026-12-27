'use strict';
/**
 * G8a.6 offline-suite helper: blocks all non-loopback network at the JS layer.
 * Usage: NODE_OPTIONS=--require ./test/block-net.cjs npm test
 * Allows 127.0.0.1, ::1, localhost for fixture servers.
 */
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const url = require('node:url');

const ALLOWED_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackHost(host) {
  if (!host) return true;
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (ALLOWED_HOSTS.has(h)) return true;
  if (/^127\./.test(h)) return true;
  if (h === '::1') return true;
  return false;
}

function block(name, target, methodName) {
  const orig = target[methodName];
  target[methodName] = function(...args) {
    let host;
    const first = args[0];
    if (first && typeof first === 'object') {
      if (first.host) host = first.host;
      else if (first.hostname) host = first.hostname;
      else if (first.url) {
        try { host = new URL(first.url).hostname; } catch { host = undefined; }
      }
    } else if (typeof first === 'string') {
      // Could be URL string
      try { host = new URL(first).hostname; } catch { host = first; }
    }
    if (!isLoopbackHost(host)) {
      const err = new Error(`BLOCKED_BY_OFFLINE_SUITE: ${name} to ${host || 'unknown'} is not allowed`);
      err.code = 'ENETUNREACH';
      throw err;
    }
    return orig.apply(this, args);
  };
}

// Patch net.connect / net.createConnection (covers TCP and some TLS internals)
block('net.connect', net, 'connect');
block('net.createConnection', net, 'createConnection');

// Patch http.request / http.get
block('http.request', http, 'request');
block('http.get', http, 'get');

// Patch https.request / https.get
block('https.request', https, 'request');
block('https.get', https, 'get');

// Patch global fetch
if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = function(input, init) {
    let host;
    try {
      const u = new URL(typeof input === 'string' ? input : input.url);
      host = u.hostname;
    } catch {
      host = undefined;
    }
    if (!isLoopbackHost(host)) {
      return Promise.reject(new Error(`BLOCKED_BY_OFFLINE_SUITE: fetch to ${host || 'unknown'} is not allowed`));
    }
    return origFetch(input, init);
  };
}

// Patch dns.lookup to block non-loopback lookups
const origLookup = dns.lookup.bind(dns);
dns.lookup = function(host, ...rest) {
  if (!isLoopbackHost(host)) {
    const cb = rest.find(a => typeof a === 'function');
    const err = new Error(`BLOCKED_BY_OFFLINE_SUITE: dns.lookup for ${String(host)}`);
    err.code = 'ENOTFOUND';
    if (cb) {
      queueMicrotask(() => cb(err));
    }
    throw err;
  }
  return origLookup(host, ...rest);
};

module.exports = {};