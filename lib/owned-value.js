// @ts-check
'use strict';
/**
 * One value with one owner. main.js replaces some of its values (a window that
 * opens and closes); a file in main/ that keeps a copy would go on using the old
 * one. The owner holds the value and tells every reader when it is replaced.
 *
 * It knows only that the value was replaced. A change inside the value, such as
 * settings.x = 1, tells nobody and needs nobody told: everyone holds the same object.
 */

/**
 * @returns {{ get: () => any, set: (value: any) => void, watch: (fn: (value: any) => void) => void }}
 *   get: the value now, null when there is none.
 *   set: keep it and tell every watcher before returning. The value it already holds tells nobody.
 *     A watcher that throws does not stop the others: all are told, then the first error is thrown on.
 *   watch: calls fn now with the value, then after each replacement.
 */
function ownedValue() {
  let value = null;
  /** @type {((value: any) => void)[]} */
  const watchers = [];
  // The value now, and once more when this watcher itself replaced it meanwhile.
  /** @param {(value: any) => void} fn */
  const tell = (fn) => { let told; do { told = value; fn(told); } while (!Object.is(told, value)); };
  return {
    get: () => value,
    set(next) {
      const v = next === undefined ? null : next;
      if (Object.is(v, value)) return;
      value = v;
      /** @type {unknown[]} */
      const errors = [];
      for (const fn of watchers) { try { tell(fn); } catch (e) { errors.push(e); } }
      if (errors.length) throw errors[0];
    },
    watch(fn) { watchers.push(fn); tell(fn); },
  };
}

/**
 * Several owned values, each by its name: owner.get('map'), owner.set('map', w),
 * owner.watch('map', fn). A name that is not in the list is a mistake and throws.
 * @param {string[]} names
 */
function ownedValues(names) {
  const all = new Map(names.map((n) => [n, ownedValue()]));
  /** @param {string} name */
  const one = (name) => {
    const v = all.get(name);
    if (!v) throw new Error(`no owned value is called ${name}`);
    return v;
  };
  return {
    /** @param {string} name */
    get: (name) => one(name).get(),
    /** @param {string} name @param {any} value */
    set: (name, value) => one(name).set(value),
    /** @param {string} name @param {(value: any) => void} fn */
    watch: (name, fn) => one(name).watch(fn),
  };
}

module.exports = { ownedValue, ownedValues };
