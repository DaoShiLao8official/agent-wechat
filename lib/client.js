/**
 * dsh-agent-group-chat · Browser / Desktop Client Plugin
 *
 * Registers a native sidebar button and full main panel inside DeepSeek Harness
 * Web & Desktop GUI, embedding the WeChat-style Agent Group Chat UI iframe and
 * bridging @modelcontextprotocol/ext-apps JSON-RPC postMessage calls to the
 * host plugin's /api/agent-group-chat/tool endpoint with automatic theme sync.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-group-chat',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    'use strict';

    var React = require('react');
    var h = React.createElement;

    var NS = 'agentGroupChat';
    var PANEL_ID = 'agentGroupChat';
    var STYLE_ATTR = 'data-dsh-agent-group-chat-css';
    var API_PREFIX = '/api/agent-group-chat';

    var zh = {
      panel: 'Agent 群聊',
    };

    var en = {
      panel: 'Agent Group',
    };

    function warn(message, error) {
      try {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[dsh-agent-group-chat] ' + message, error || '');
        }
      } catch (_ignored) {
        // ignore
      }
    }

    function detectDshTheme() {
      try {
        var root = document.documentElement;
        var body = document.body;
        var attr =
          (root && root.getAttribute('data-theme')) ||
          (body && body.getAttribute('data-theme')) ||
          '';
        if (attr) {
          var low = String(attr).toLowerCase();
          if (low.indexOf('dark') >= 0) return 'dark';
          if (low.indexOf('light') >= 0) return 'light';
        }
        if (root && root.classList && root.classList.contains('dark')) return 'dark';
        if (body && body.classList && body.classList.contains('dark')) return 'dark';
        if (body && typeof window.getComputedStyle === 'function') {
          var bg = window.getComputedStyle(body).backgroundColor || '';
          var m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
          if (m) {
            var lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
            return lum < 128 ? 'dark' : 'light';
          }
        }
        if (typeof window.matchMedia === 'function') {
          return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        }
      } catch (_ignored) {
        // ignore
      }
      return 'light';
    }

    function PanelIcon() {
      return h(
        'svg',
        {
          width: 18,
          height: 18,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', {
          d: 'M17 20h5v-2a3 3 0 0 0-5.356-1.857',
        }),
        h('path', {
          d: 'M7 20H2v-2a3 3 0 0 1 5.356-1.857',
        }),
        h('path', {
          d: 'M17 20H7v-2a5 5 0 0 1 10 0v2z',
        }),
        h('circle', { cx: 12, cy: 7, r: 3.2 }),
        h('circle', { cx: 18.5, cy: 9.5, r: 2.2 }),
        h('circle', { cx: 5.5, cy: 9.5, r: 2.2 }),
      );
    }

    function AgentGroupChatPage() {
      var iframeRef = React.useRef(null);

      React.useEffect(function () {
        var lastTheme = detectDshTheme();

        function postToFrame(payload) {
          var frame = iframeRef.current;
          if (!frame || !frame.contentWindow) return;
          try {
            frame.contentWindow.postMessage(payload, '*');
          } catch (_err) {
            // ignore
          }
        }

        function syncTheme() {
          var nextTheme = detectDshTheme();
          if (nextTheme !== lastTheme) {
            lastTheme = nextTheme;
            postToFrame({
              jsonrpc: '2.0',
              method: 'ui/notifications/host-context-changed',
              params: { theme: nextTheme },
            });
          }
        }

        function handleMessage(event) {
          var frame = iframeRef.current;
          if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) {
            return;
          }
          var msg = event.data;
          if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
            return;
          }
          var hasId = msg.id !== undefined && msg.id !== null;
          var method = typeof msg.method === 'string' ? msg.method : '';

          if (!method) return;

          if (method === 'ui/initialize') {
            lastTheme = detectDshTheme();
            if (hasId) {
              postToFrame({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: (msg.params && msg.params.protocolVersion) || '2026-01-26',
                  hostInfo: {
                    name: 'deepseek-harness',
                    version: '1.0.0',
                  },
                  hostCapabilities: {
                    serverTools: {},
                  },
                  hostContext: {
                    theme: lastTheme,
                    displayMode: 'fullscreen',
                  },
                },
              });
            }
            return;
          }

          if (method === 'ping') {
            if (hasId) {
              postToFrame({ jsonrpc: '2.0', id: msg.id, result: {} });
            }
            return;
          }

          if (method === 'tools/call') {
            var params = msg.params || {};
            var toolName = typeof params.name === 'string' ? params.name : '';
            var toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
            fetch(API_PREFIX + '/tool', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: toolName, arguments: toolArgs }),
            })
              .then(function (resp) {
                return resp.json().then(function (data) {
                  return { ok: resp.ok, status: resp.status, data: data };
                });
              })
              .then(function (res) {
                if (!hasId) return;
                if (!res.ok) {
                  postToFrame({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32000,
                      message: (res.data && res.data.error) || 'HTTP ' + res.status,
                    },
                  });
                  return;
                }
                postToFrame({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: res.data,
                });
              })
              .catch(function (err) {
                if (!hasId) return;
                postToFrame({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: (err && err.message) || String(err),
                  },
                });
              });
            return;
          }

          // Notifications (ui/notifications/initialized, ui/notifications/size-changed, etc.)
          if (!hasId) return;

          postToFrame({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32601,
              message: 'Method not supported by DSH host: ' + method,
            },
          });
        }

        window.addEventListener('message', handleMessage);

        var observer = null;
        if (typeof MutationObserver === 'function' && document.documentElement) {
          observer = new MutationObserver(syncTheme);
          observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['data-theme', 'class', 'style'],
          });
        }

        var mq =
          typeof window.matchMedia === 'function'
            ? window.matchMedia('(prefers-color-scheme: dark)')
            : null;
        if (mq && typeof mq.addEventListener === 'function') {
          mq.addEventListener('change', syncTheme);
        }

        return function () {
          window.removeEventListener('message', handleMessage);
          if (observer) observer.disconnect();
          if (mq && typeof mq.removeEventListener === 'function') {
            mq.removeEventListener('change', syncTheme);
          }
        };
      }, []);

      return h(
        'div',
        {
          className: 'dsh-agc-root',
          'data-dsh-agent-group-chat': 'true',
          'data-panel': PANEL_ID,
        },
        h('iframe', {
          ref: iframeRef,
          className: 'dsh-agc-iframe',
          src: API_PREFIX + '/ui',
          title: 'Agent Group Chat',
          allow: 'clipboard-read; clipboard-write',
        }),
      );
    }

    var CSS = [
      '.dsh-agc-root{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;min-width:0;overflow:hidden;background:var(--dsw-alias-bg-base,#f5f5f5)}',
      '.dsh-agc-iframe{flex:1 1 auto;width:100%;height:100%;border:0;display:block;background:transparent}',
    ].join('\n');

    function installStyles() {
      if (typeof document === 'undefined') return function () {};
      var previous = document.querySelectorAll('style[' + STYLE_ATTR + ']');
      for (var i = 0; i < previous.length; i++) {
        previous[i].remove();
      }
      var style = document.createElement('style');
      style.setAttribute(STYLE_ATTR, 'true');
      style.textContent = CSS;
      document.head.appendChild(style);
      return function () {
        style.remove();
      };
    }

    var inject = ['slots', 'locale'];

    function apply(ctx) {
      var disposers = [];

      try {
        ctx.effect(function () {
          return ctx.locale.register(NS, { zh: zh, en: en });
        }, 'dsh-agent-group-chat: dictionaries');
      } catch (error) {
        warn('字典注册失败，界面回退到内置中文', error);
      }

      var t = ctx.locale.bind(NS);
      disposers.push(installStyles());

      if (ctx.slots === undefined || ctx.slots === null || typeof ctx.slots.inject !== 'function') {
        warn('slots 服务不可用，Agent 群聊面板未注册');
      } else {
        disposers.push(
          ctx.slots.inject('main', function* () {
            yield ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, AgentGroupChatPage);
          }),
        );
        disposers.push(
          ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 25,
                label: function () {
                  var label = t('panel');
                  return typeof label === 'string' && label !== '' && label !== 'panel' ? label : zh.panel;
                },
                locale: NS,
              },
              PanelIcon,
            );
          }),
        );
      }

      return function dispose() {
        for (var i = disposers.length - 1; i >= 0; i--) {
          var fn = disposers[i];
          if (typeof fn !== 'function') continue;
          try {
            fn();
          } catch (error) {
            warn('注销时出错', error);
          }
        }
      };
    }

    exports.NS = NS;
    exports.PANEL_ID = PANEL_ID;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
