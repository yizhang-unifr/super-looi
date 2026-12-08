/**
 * Builds the self-contained HTML page loaded into the hidden persistent WKWebView.
 * Uses the official YouTube IFrame Player API and posts structured events to
 * `window.webkit.messageHandlers.looiMediaPlayer`.
 */
export const YOUTUBE_PLAYER_BASE_URL = "https://www.youtube.com/";

export function buildYouTubeIframePlayerHtml(): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
    #player { width: 1px; height: 1px; }
  </style>
</head>
<body>
  <div id="player"></div>
  <script>
    (function() {
      var player = null;
      var ready = false;
      var pending = null;

      function post(payload) {
        try {
          if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.looiMediaPlayer) {
            window.webkit.messageHandlers.looiMediaPlayer.postMessage(payload);
          }
        } catch (_) {}
      }

      function applyPlay(videoId, volume) {
        if (!player || !ready) {
          pending = { videoId: videoId, volume: volume };
          return;
        }
        try {
          if (typeof volume === 'number') {
            player.setVolume(Math.max(0, Math.min(100, Math.round(volume))));
          }
          player.loadVideoById({ videoId: String(videoId), startSeconds: 0 });
          player.playVideo();
        } catch (err) {
          post({ type: 'player_error', errorCode: -1, message: String(err && err.message || err) });
        }
      }

      window.__looiYt = {
        play: function(videoId, volume) {
          applyPlay(videoId, volume);
        },
        pause: function() {
          if (player && ready) {
            try { player.pauseVideo(); } catch (_) {}
          }
        },
        resume: function() {
          if (player && ready) {
            try { player.playVideo(); } catch (_) {}
          }
        },
        stop: function() {
          pending = null;
          if (player && ready) {
            try { player.stopVideo(); } catch (_) {}
          }
        },
        setVolume: function(volume) {
          if (player && ready) {
            try {
              player.setVolume(Math.max(0, Math.min(100, Math.round(Number(volume) || 0))));
            } catch (_) {}
          }
        }
      };

      window.onYouTubeIframeAPIReady = function() {
        try {
          player = new YT.Player('player', {
            height: '1',
            width: '1',
            playerVars: {
              autoplay: 1,
              controls: 0,
              disablekb: 1,
              fs: 0,
              modestbranding: 1,
              playsinline: 1,
              rel: 0,
              origin: 'https://www.youtube.com'
            },
            events: {
              onReady: function() {
                ready = true;
                var startedPending = Boolean(pending);
                post({ type: 'ready', startedPending: startedPending });
                if (pending) {
                  var next = pending;
                  pending = null;
                  applyPlay(next.videoId, next.volume);
                }
              },
              onStateChange: function(ev) {
                var code = ev && typeof ev.data === 'number' ? ev.data : -99;
                var data = player && typeof player.getVideoData === 'function' ? player.getVideoData() : null;
                var title = data && typeof data.title === 'string' ? data.title : '';
                var videoId = data && typeof data.video_id === 'string' ? data.video_id : '';
                post({ type: 'state', stateCode: code, title: title, videoId: videoId });
              },
              onError: function(ev) {
                var errCode = ev && typeof ev.data === 'number' ? ev.data : -1;
                post({ type: 'player_error', errorCode: errCode });
              }
            }
          });
        } catch (err) {
          post({ type: 'player_error', errorCode: -2, message: String(err && err.message || err) });
        }
      };

      var tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.onerror = function() {
        post({ type: 'player_error', errorCode: -3, message: 'Failed to load YouTube IFrame Player API' });
      };
      document.head.appendChild(tag);
    })();
  </script>
</body>
</html>`;
}
