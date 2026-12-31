module.exports = {
  "name": "wideHarvest",
  "minWorkers": 3,
  "maxWorkers": 8,
  "energyPerWorker": 200,
  "workerBonus": 1,
  "upgradeFirst": false,
  "fillSpawnBeforeUpgrade": true,
  "buildWhileWorking": true,
  "minBodyPairs": 1,
  "maxBodyPairs": 4,
  "cpuSoftLimit": 15,
  "firstBody": [
    "work",
    "work",
    "carry",
    "move"
  ],
  "pairPattern": [
    "work",
    "carry",
    "move"
  ],
  "telemetryEvery": 25,
  "buildExtensions": true,
  "buildTower": true,
  "roleSplit": true,
  "maintainUpgrader": true,
  "upgraderFillsSpawn": false,
  "maxBuilders": 2
};
