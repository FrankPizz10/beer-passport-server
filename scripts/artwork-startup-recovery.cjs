// Candidates are diagnostic evidence only. They never grant cleanup rights.
function startupCandidates(project, resources) {
  if (!/^bp-artwork-p1-[a-f0-9]{16}$/.test(project)) throw new Error('Invalid P1 project');
  const valid = (values, predicate) => [...new Set(values.filter(predicate))].sort();
  return {
    ownership: 'unverified',
    containers: valid(resources[0], value => /^[a-f0-9]{64}$/.test(value)),
    volumes: valid(resources[1], value =>
      [project + '_postgres-data', project + '_artwork-data'].includes(value),
    ),
    networks: valid(resources[2], value => /^[a-f0-9]{12,64}$/.test(value)),
  };
}

module.exports = { startupCandidates };
