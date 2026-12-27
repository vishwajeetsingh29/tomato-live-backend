import { describe, expect, it } from 'vitest';
import { estimateTravelSeconds, haversineDistanceKm } from '../../src/utils/geo';

describe('Geo utilities unit tests', () => {
  it('calculates zero distance for identical coordinates', () => {
    expect(haversineDistanceKm(12.9716, 77.5946, 12.9716, 77.5946)).toBe(0);
  });

  it('calculates approximate Haversine distance accurately', () => {
    // ~1.11 km per 0.01 deg latitude
    const km = haversineDistanceKm(12.9716, 77.5946, 12.9816, 77.5946);
    expect(km).toBeGreaterThan(1.05);
    expect(km).toBeLessThan(1.15);
  });

  it('estimates travel seconds from speed and distance', () => {
    expect(estimateTravelSeconds(5, 25)).toBe(720);
    expect(estimateTravelSeconds(0, 25)).toBe(0);
  });
});
