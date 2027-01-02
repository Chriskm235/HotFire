return sensorVerdict(function() if m('TC_THR') < BANDS.litWallC then return 'TC-THR is cold too: two thermocouples agree' end end)
