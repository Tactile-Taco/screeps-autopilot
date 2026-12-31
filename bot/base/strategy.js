module.exports = {
  "name": "fastUpgrade",
  "minWorkers": 2,
  "maxWorkers": 4,
  "energyPerWorker": 300,
  "workerBonus": 0,
  "upgradeFirst": true,
  "fillSpawnBeforeUpgrade": true,
  "buildWhileWorking": false,
  "minBodyPairs": 1,
  "maxBodyPairs": 3,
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
