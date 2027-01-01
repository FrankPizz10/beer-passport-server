import { PrismaClient } from '@prisma/client';
import { resolveArtworkBatch, ArtworkTarget } from '../../src/Artwork/resolver';
import { foregroundRect } from '../../src/Artwork/composition';
import { fixtureDb, fixturePin } from './resolverFixtures';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { explain, foregroundRect: agentRect } = require('../../scripts/agent/artwork-explain.cjs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { syntheticExport } = require('../agent/synthetic-export.cjs');

test('local explanation agrees with Server A2 resolution and geometry', async () => {
  const snapshot = syntheticExport();
  const pins = snapshot.artwork.map(
    (p: {
      id: number;
      role: string;
      category_id: number | null;
      style_id: number | null;
      version: { variants: { variant: string }[] };
      placement: unknown;
    }) => {
      const target: Record<string, number> = {};
      if (p.category_id) target.category_id = p.category_id;
      else if (p.style_id) target.style_id = p.style_id;
      else throw new Error('Missing fixture target');
      const pin = fixturePin(
        p.role,
        target,
        p.id,
        p.version.variants.map(v => v.variant),
      );
      return { ...pin, placement: p.placement } as typeof pin;
    },
  );
  // The fixture helper generates derivative keys from asset/version IDs.
  // Preserve its version IDs in the exported metadata for comparison.
  const adjusted = {
    ...snapshot,
    artwork: snapshot.artwork.map((p: { id: number; version_id: number; version: object }) => ({
      ...p,
      version_id: p.id + 100,
      version: { ...p.version, number: 2 },
    })),
  };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { digest } = require('../../scripts/agent/artwork-explain.cjs');
  const body = Object.fromEntries(Object.entries(adjusted).filter(([key]) => key !== 'sha256'));
  const wire = { ...body, sha256: digest(body) };
  const targets: ArtworkTarget[] = [
    { type: 'beer', id: 1, styleId: 1, categoryId: 2 },
    { type: 'beer', id: 2, styleId: 1, categoryId: 1 },
    { type: 'style', id: 1 },
    { type: 'category', id: 2 },
  ];
  for (const target of targets)
    for (const theme of ['day', 'night'] as const) {
      const actual = explain(wire, {
        snapshot_id: wire.sha256,
        type: target.type,
        id: target.id,
        theme,
      });
      const [expected] = await resolveArtworkBatch(
        fixtureDb(pins).db as unknown as PrismaClient,
        [target],
        theme,
        async () => 'fixture',
      );
      for (const role of ['scene', 'glassware']) {
        const canonical = expected[role === 'glassware' ? 'foreground' : 'scene'] as {
          source: string;
          asset_id: number;
          version: number;
          variant: string;
          variant_fallback: string | null;
        };
        for (const key of ['source', 'asset_id', 'version', 'variant', 'variant_fallback'] as const)
          expect(actual.roles[role][key]).toEqual(canonical[key]);
      }
      for (const surface of actual.composition.surfaces) {
        const reference = expected.composition.surfaces.find(s => s.id === surface.id);
        const layer = reference?.layers.find(l => l.role === 'foreground');
        if (!layer?.box) throw new Error('Missing reference foreground');
        for (const key of ['placement', 'box', 'placement_source'] as const)
          expect(surface.foreground[key]).toEqual(layer[key]);
        for (const width of [320, 390]) {
          const source = { width: 100, height: 200 },
            size = { width, height: (width * 300) / 390 };
          expect(
            agentRect(source, size, surface.foreground.box, surface.foreground.placement),
          ).toEqual(foregroundRect(source, size, layer.box, layer.placement));
        }
      }
    }
});
