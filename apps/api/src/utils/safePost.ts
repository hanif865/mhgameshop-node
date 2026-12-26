import https from 'https';
import http from 'http';
import dns from 'dns';
import { BlockList, isIP, type LookupFunction } from 'net';
import { env } from '../config/env';

/**
 * রিসেলারের দেওয়া URL-এ POST। URL আমাদের হাতে নেই, তাই সেটা দিয়ে যেন ভেতরের
 * নেটওয়ার্কে (ডাটাবেস, Redis, ক্লাউড মেটাডেটা) পৌঁছানো না যায় — ঠিকানা যাচাই হয়
 * সংযোগের মুহূর্তে, তাই পরে DNS বদলেও ফাঁকি দেওয়া যায় না। redirect অনুসরণ করি না।
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net, prefix, 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return blocked.check(ip, 'ipv4');
  // ::ffff:127.0.0.1 — IPv6-এর মোড়কে IPv4
  return ip.toLowerCase().startsWith('::ffff:') || blocked.check(ip, 'ipv6');
}

export function assertPublicHttpsUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw new Error('Webhook URL must start with https://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivateAddress(host)) throw new Error('Webhook URL must be a public address.');
  return url;
}

const publicLookup: LookupFunction = (hostname, options, cb) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return cb(err, '', 0);
    if (addresses.some((a) => isPrivateAddress(a.address))) {
      return cb(new Error('Webhook URL must be a public address.'), '', 0);
    }
    if (options.all) return cb(null, addresses);
    return cb(null, addresses[0].address, addresses[0].family);
  });
};

/** স্ট্যাটাস কোড ফেরত দেয়; সংযোগ না হলে throw করে। */
export function safePost(raw: string, body: string, headers: Record<string, string>): Promise<number> {
  const testing = env.NODE_ENV === 'test'; // টেস্টের webhook সার্ভার লোকাল
  const url = testing ? new URL(raw) : assertPublicHttpsUrl(raw);
  const client = url.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
        signal: AbortSignal.timeout(10_000),
        ...(testing ? {} : { lookup: publicLookup }),
      },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy(); // উত্তরের লেখা লাগে না
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
