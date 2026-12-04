import { describe, expect, it } from 'vitest';
import { hostRefusal, isPublicIp, isSameSite, parseIPv4 } from '@/lib/ssrf';

/** What the icon fetcher must never connect to. */

describe('addresses a lookup returned', () => {
  it('I-icon-15: private, loopback, link-local, CGNAT, metadata and reserved IPv4 are refused', () => {
    for (const ip of [
      '0.0.0.0',
      '10.0.0.1',
      '10.255.255.255',
      '127.0.0.1',
      '127.8.8.8',
      '169.254.169.254',
      '169.254.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '100.127.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });

  it('I-icon-16: public IPv4 addresses next to those ranges are fine', () => {
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '193.62.0.1',
      '129.132.0.1',
    ]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
  });

  it('I-icon-17: loopback, unique-local, link-local, multicast, documentation and unspecified IPv6 are refused', () => {
    for (const ip of [
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'febf::1',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '100::1',
      '64:ff9b:1::1',
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });

  it('I-icon-18: IPv4 inside IPv6 is judged by the IPv4 address: mapped, NAT64 and 6to4', () => {
    expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIp('::ffff:10.1.2.3')).toBe(false);
    expect(isPublicIp('::ffff:169.254.169.254')).toBe(false);
    expect(isPublicIp('::ffff:7f00:1')).toBe(false);
    expect(isPublicIp('::ffff:8.8.8.8')).toBe(true);
    expect(isPublicIp('64:ff9b::7f00:1')).toBe(false);
    expect(isPublicIp('64:ff9b::808:808')).toBe(true);
    expect(isPublicIp('2002:7f00:1::1')).toBe(false);
    expect(isPublicIp('2002:0808:0808::1')).toBe(true);
  });

  it('I-icon-19: public IPv6 is fine; text that is no address, or a spelling tricks play with, is refused', () => {
    expect(isPublicIp('2606:4700:4700::1111')).toBe(true);
    expect(isPublicIp('2a00:1450:4001:81b::200e')).toBe(true);
    expect(isPublicIp('[2606:4700:4700::1111]')).toBe(true);
    for (const bad of [
      '',
      'localhost',
      'example.org',
      '1.2.3',
      '1.2.3.4.5',
      '256.1.1.1',
      '0x7f.0.0.1',
      '2130706433',
      '01.1.1.1x',
      '::g',
      ':::',
      '1::2::3',
    ]) {
      expect(isPublicIp(bad), bad).toBe(false);
    }
  });

  it('I-icon-20: only the plain dotted form is an IPv4 address', () => {
    expect(parseIPv4('1.2.3.4')).toEqual([1, 2, 3, 4]);
    expect(parseIPv4('1.2.3')).toBeNull();
    expect(parseIPv4('1.2.3.256')).toBeNull();
    expect(parseIPv4('a.b.c.d')).toBeNull();
  });
});

describe('host names that are refused without a lookup', () => {
  it('I-icon-21: IP literals in every spelling, localhost and internal names', () => {
    for (const host of [
      '127.0.0.1',
      '10.0.0.5',
      '169.254.169.254',
      '[::1]',
      '::1',
      '2130706433',
      '0x7f.0.0.1',
      '0x7f000001',
      '127.1',
      '017700000001',
      'localhost',
      'LOCALHOST',
      'localhost.',
      'foo.localhost',
      'printer.local',
      'metadata.google.internal',
      'db.internal',
      'router.lan',
      'nas.home',
      'x.corp',
      'host.home.arpa',
      'intranet',
      'single',
      '',
      'a b.org',
      'ex ample.org',
      'user@example.org',
      'example.org:8443',
      'a..org',
    ]) {
      expect(hostRefusal(host), host).not.toBeNull();
    }
  });

  it('I-icon-22: ordinary public names may be tried', () => {
    for (const host of [
      'ethz.ch',
      'www.ox.ac.uk',
      'cs.u-tokyo.ac.jp',
      'xn--bcher-kva.de',
      'example.org.',
      'EXAMPLE.ORG',
    ]) {
      expect(hostRefusal(host), host).toBeNull();
    }
  });
});

describe('the same site', () => {
  it('I-icon-23: the domain and what is below it, nothing else', () => {
    expect(isSameSite('ethz.ch', 'ethz.ch')).toBe(true);
    expect(isSameSite('www.ethz.ch', 'ethz.ch')).toBe(true);
    expect(isSameSite('static.cdn.ethz.ch', 'ethz.ch')).toBe(true);
    expect(isSameSite('ETHZ.CH.', 'ethz.ch')).toBe(true);
    expect(isSameSite('evilethz.ch', 'ethz.ch')).toBe(false);
    expect(isSameSite('ethz.ch.evil.example', 'ethz.ch')).toBe(false);
    expect(isSameSite('ch', 'ethz.ch')).toBe(false);
    expect(isSameSite('ox.ac.uk', 'cs.ox.ac.uk')).toBe(false);
  });
});
