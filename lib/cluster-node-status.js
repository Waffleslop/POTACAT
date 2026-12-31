// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Casey Stanton
//
// What each window shows of a DX cluster node: its dot, and one line when the
// login did not work. The state itself is lib/dxcluster.js `ready` and
// `problem`. Dual-mode: `require` in main, `window.ClusterNodeStatus` in a page.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ClusterNodeStatus = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** The nodes as the windows get them, from main's Map of id -> { client, nodeConfig }. */
  function list(clients) {
    return Array.from(clients, function (pair) {
      var e = pair[1];
      return { id: pair[0], name: e.nodeConfig.name, host: e.nodeConfig.host, connected: !!e.client.ready, problem: e.client.problem || '' };
    });
  }

  /** One node in words: the problem if there is one. */
  function words(ns) {
    return ns.problem || (ns.connected ? 'connected' : 'disconnected');
  }

  /** The end of a node's name in a short list. */
  function suffix(ns) {
    return ns.connected ? '' : ns.problem ? ' (login problem)' : ' (offline)';
  }

  /** A row of the node list in Settings > Spots: the dot, and the problem line under the node's boxes. */
  function paint(item, ns) {
    var problem = (ns && ns.problem) || '';
    var dot = item.querySelector('.node-status-dot');
    if (dot) {
      dot.classList.toggle('connected', !!(ns && ns.connected));
      dot.classList.toggle('problem', !!problem);
    }
    var line = item.querySelector('.node-item-problem');
    if (!line && problem) {
      line = item.ownerDocument.createElement('div');
      line.className = 'node-item-problem';
      item.querySelector('.node-item-info').appendChild(line);
    }
    if (line) line.textContent = problem;
  }

  return { list: list, words: words, suffix: suffix, paint: paint };
});
