'use strict';
// The QSO board in the JTCAT window: My Activity's other view. The cards and
// columns are lib/jtcat-qso-board.js; this puts them on the page and listens to
// the messages the window already gets. It keeps the board up to date while the
// list is showing, so a switch shows the QSOs so far. The choice is a property
// of this screen (localStorage), like Stream / Stations.
window.JtcatQsoBoardView = (function () {
  var LS_KEY = 'jtcat-my-activity-view';

  // o: { api, myCall(), answer(card), menu(event, decode) }. Returns { clear }.
  function attach(o) {
    var B = window.JtcatQsoBoard, api = o.api;
    var el = document.getElementById('jp-qso-board');
    var list = document.getElementById('jp-my-activity');
    var select = document.getElementById('jp-my-view');
    var board = B.create(), drawn = '';

    function render() {
      if (el.hidden) return;
      var now = Date.now(), tops = {}, left = el.scrollLeft;
      el.querySelectorAll('.jp-kb-col').forEach(function (c) { tops[c.dataset.col] = c.querySelector('.jp-kb-cards').scrollTop; });
      el.innerHTML = B.boardHtml(board, now);
      el.querySelectorAll('.jp-kb-col').forEach(function (c) { c.querySelector('.jp-kb-cards').scrollTop = tops[c.dataset.col] || 0; });
      el.scrollLeft = left;
      drawn = B.layoutKey(board, now);
    }
    function show(asBoard, save) {
      el.hidden = !asBoard;
      list.hidden = asBoard;
      select.value = asBoard ? 'board' : 'list';
      if (save) { try { localStorage.setItem(LS_KEY, select.value); } catch (e) {} }
      if (asBoard) render();
      else list.scrollTop = list.scrollHeight;
    }

    api.onJtcatDecode(function (data) {
      var me = (data && data.myCall) || o.myCall(), hit = false;
      ((data && data.results) || []).forEach(function (d) {
        if (data.slot) d.slot = data.slot; // a double-click answers in the right slot
        if (B.noteDecode(board, d, me, Date.now())) hit = true;
      });
      if (hit) render();
    });
    api.onJtcatTxStatus(function (data) {
      if (data && data.state === 'tx') B.noteTx(board, data.message, o.myCall(), Date.now());
      else B.noteRx(board);
      render();
    });
    api.onJtcatQsoState(function (q) { B.noteState(board, q, Date.now()); render(); });
    api.onJtcatQsoLogged(function (data) { B.noteLogged(board, data, Date.now()); render(); });

    // Once a second: the ages in place (a full redraw between the two clicks of
    // a double-click would lose it), a redraw only when a card changes column.
    setInterval(function () {
      if (el.hidden) return;
      var now = Date.now();
      if (B.layoutKey(board, now) !== drawn) { render(); return; }
      el.querySelectorAll('.jp-kb-card').forEach(function (n) {
        var c = board.cards[n.dataset.call];
        if (c) n.querySelector('.jp-kb-age').textContent = B.ageText(now - c.lastAt);
      });
    }, 1000);

    function cardOf(ev) {
      var n = ev.target.closest('.jp-kb-card');
      return n ? board.cards[n.dataset.call] : null;
    }
    el.addEventListener('dblclick', function (ev) { var c = cardOf(ev); if (c) o.answer(c); });
    el.addEventListener('contextmenu', function (ev) { var c = cardOf(ev); if (c && c.decode) o.menu(ev, c.decode); });
    select.addEventListener('change', function () { show(select.value === 'board', true); });

    var saved = '';
    try { saved = localStorage.getItem(LS_KEY); } catch (e) {}
    show(saved === 'board', false);
    return { clear: function () { B.clear(board); render(); } };
  }

  return { attach: attach };
})();
