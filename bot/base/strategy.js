// Default strategy parameters. Variants override individual keys.
module.exports = {
  name: 'base',
  minWorkers: 2,
  maxWorkers: 6,
  energyPerWorker: 250,
  workerBonus: 0,
  upgradeFirst: true,
  fillSpawnBeforeUpgrade: true,
  buildWhileWorking: true,
  minBodyPairs: 1,
  maxBodyPairs: 4,
  cpuSoftLimit: 15,
  firstBody: ['work', 'work', 'carry', 'move'],
  pairPattern: ['work', 'carry', 'move'],
  telemetryEvery: 25,
  buildExtensions: true,
  buildTower: true
};
