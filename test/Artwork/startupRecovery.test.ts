const { startupCandidates } = jest.requireActual<{
  startupCandidates: (
    project: string,
    resources: string[][],
  ) => {
    ownership: string;
    containers: string[];
    volumes: string[];
    networks: string[];
  };
}>('../../scripts/artwork-startup-recovery.cjs');

test('startup diagnostics retain only bounded project candidates without granting ownership', () => {
  const project = 'bp-artwork-p1-0123456789abcdef';
  const id = 'a'.repeat(64);
  expect(
    startupCandidates(project, [
      [id, id, 'untrusted output'],
      [project + '_postgres-data', 'another-project_artwork-data', project + '_unknown'],
      ['abcdef123456', 'untrusted output'],
    ]),
  ).toEqual({
    ownership: 'unverified',
    containers: [id],
    volumes: [project + '_postgres-data'],
    networks: ['abcdef123456'],
  });
});

test('startup diagnostics reject an invalid project', () => {
  expect(() => startupCandidates('other-project', [[], [], []])).toThrow('Invalid P1 project');
});
