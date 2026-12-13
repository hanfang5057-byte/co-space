/**
 * The review kernel's dependency and host-global rules.
 *
 * Shared by the boundary check and its tests so the counterexamples are checked
 * by the same code that guards the real sources.
 */
import { strict as assert } from 'node:assert';

export function assertKernelPurity(file: string, source: string): void {
  const specifiers = [
    ...source.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/g),
    ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
  ].map((match) => match[1] ?? '');
  for (const specifier of specifiers)
    assert.ok(
      specifier.startsWith('.') || specifier.startsWith('@cospace/'),
      `${file} must stay host- and dependency-neutral: ${specifier}`,
    );
  assert.doesNotMatch(
    source,
    /\b(?:window|localStorage|sessionStorage|chrome)\s*\./,
    `${file} must not read host globals`,
  );
}
