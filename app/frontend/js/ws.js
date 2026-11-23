/**
 * ws.js - Client WebSocket cu reconectare automată și transmitere de evenimente.
 */

const WS = {
  socket: null,
  handlers: new Map(),
  reconnectTimer: null,

  init() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    const wsUrl = `${protocol}//${host}/ws`;

    this.socket = new WebSocket(wsUrl);

    this.socket.onopen = () => {
      console.log('WebSocket conectat cu succes la server.');
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
    };

    this.socket.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        const type = data.type;
        const listeners = this.handlers.get(type) || [];
        listeners.forEach((fn) => fn(data));

        // Handler global '*'
        const allListeners = this.handlers.get('*') || [];
        allListeners.forEach((fn) => fn(data));
      } catch (e) {
        console.error('Eroare la parsarea mesajului WebSocket:', e);
      }
    };

    this.socket.onclose = () => {
      console.warn('Conexiunea WebSocket s-a închis. Reconectare în 2 secunde...');
      this.reconnect();
    };

    this.socket.onerror = (err) => {
      console.error('Eroare WebSocket:', err);
      this.socket.close();
    };
  },

  reconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.init();
    }, 2000);
  },

  on(eventType, callback) {
    if (!this.handlers.has(eventType)) {
      this.handlers.set(eventType, []);
    }
    this.handlers.get(eventType).push(callback);
  },

  send(data) {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(typeof data === 'string' ? data : JSON.stringify(data));
    }
  },
};
