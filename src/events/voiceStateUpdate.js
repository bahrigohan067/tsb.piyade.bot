const { Events } = require('discord.js');
const activityTracker = require('../utils/activityTracker');
const privateRoomManager = require('../utils/privateRoomManager');
const voiceStayManager = require('../utils/voiceStayManager');

// Tek merkezi voiceStateUpdate dağıtıcısı (çift dinleyici açmadan tüm ses modüllerini besler)
module.exports = {
  name: Events.VoiceStateUpdate,
  execute(oldState, newState) {
    activityTracker.handleVoiceStateUpdate(oldState, newState);
    privateRoomManager.handleVoiceStateUpdate(oldState, newState);
    voiceStayManager.handleVoiceStateUpdate(oldState, newState);
  },
};
