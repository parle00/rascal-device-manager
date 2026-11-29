import { describe, expect, it } from 'vitest';
import {
  bandFromFrequency,
  channelToFrequency,
  frequencyToChannel,
  ipInCidr,
  isValidIPv4,
  isValidSsid,
  isValidSubnetMask,
  isValidWpaPassphrase,
  maskToPrefix,
  prefixToMask,
  signalLevelFromDbm,
  signalQualityFromDbm,
} from '../../src/shared/network';

describe('shared network helpers', () => {
  it('validates IPv4 and masks', () => {
    expect(isValidIPv4('192.168.1.1')).toBe(true);
    expect(isValidIPv4('256.1.1.1')).toBe(false);
    expect(isValidIPv4('01.2.3.4')).toBe(false);
    expect(isValidSubnetMask('255.255.255.0')).toBe(true);
    expect(isValidSubnetMask('255.0.255.0')).toBe(false);
    expect(maskToPrefix('255.255.255.0')).toBe(24);
    expect(prefixToMask(20)).toBe('255.255.240.0');
    expect(ipInCidr('192.168.1.77', '192.168.1.0/24')).toBe(true);
    expect(ipInCidr('192.168.2.1', '192.168.1.0/24')).toBe(false);
  });

  it('converts channels and frequencies', () => {
    expect(frequencyToChannel(2437)).toBe(6);
    expect(frequencyToChannel(2484)).toBe(14);
    expect(frequencyToChannel(5180)).toBe(36);
    expect(channelToFrequency(11)).toBe(2462);
    expect(channelToFrequency(149)).toBe(5745);
    expect(bandFromFrequency(5745)).toBe('5GHz');
    expect(bandFromFrequency(6115)).toBe('6GHz');
  });

  it('maps signal strength', () => {
    expect(signalQualityFromDbm(-50)).toBe(100);
    expect(signalQualityFromDbm(-75)).toBe(50);
    expect(signalLevelFromDbm(-45)).toBe(4);
    expect(signalLevelFromDbm(-70)).toBe(2);
    expect(signalLevelFromDbm(-95)).toBe(0);
  });

  it('validates SSIDs (bytes, not characters) and WPA passphrases', () => {
    expect(isValidSsid('a'.repeat(32))).toBe(true);
    expect(isValidSsid('ş'.repeat(17))).toBe(false); // 34 bytes
    expect(isValidSsid('bad\nname')).toBe(false);
    expect(isValidWpaPassphrase('1234567')).toBe(false);
    expect(isValidWpaPassphrase('12345678')).toBe(true);
    expect(isValidWpaPassphrase('ünicode-pass')).toBe(false);
  });
});
