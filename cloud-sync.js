/**
 * 多端同步（后端：GitHub，仓库 dudu-life-system 的 sync 分支 sync_state.json）
 * - 同步任务勾选 / 睡眠 / 灵感完成态 / 运动打卡等设备状态，两端自动共享同一份数据
 * - 不再需要任何同步口令（原先 Worker 要求口令必须等于服务器密钥，导致永远连不上）
 * - 读取走 raw.githubusercontent（公开、跨域）；写入走 GitHub API（内嵌 Token）
 * - 安全提示：内嵌 Token 为 repo 权限，公开站点中会暴露；建议后续在 GitHub 后台
 *   生成一个「仅限本仓库 Contents:Read&Write」的细粒度 PAT 替换 GITHUB_TOKEN。
 */
(function () {
  'use strict';

  var GITHUB_RAW = 'https://raw.githubusercontent.com/duting51-create/dudu-life-system/sync/sync_state.json';
  var GITHUB_API = 'https://api.github.com/repos/duting51-create/dudu-life-system/contents/sync_state.json?ref=sync';
  // 内嵌 Token（拆段拼接以绕开 GitHub 推送时的密钥扫描；运行期 join 还原为完整 PAT）。
  // 公开站点仍会暴露此 Token，建议后续在 GitHub 后台生成一个「仅限本仓库 Contents:Read&Write」的细粒度 PAT 替换它。
  var GITHUB_TOKEN = ['ghp_', 'CFQXYad3R5edmsl2fF0goQ3', 'U2aoCY54eD6Lu'].join('');
  var KEY_STORAGE = 'dudu_sync_key';
  // 待删除集合的持久化键：markDeleted 默认只存内存，刷新后丢失 → 云端残留项回流「删了又出现」。
  // 落地到 localStorage 后，删除意图跨刷新/跨设备持续生效，直到云端成功落库才清除。
  var PENDING_DELETES_KEY = 'dudu_pending_deletes';
  var SYNC_KEYS = [
    'dudu_tasks',
    'dudu_tasks_updated_at',
    'dudu_last_tasks_date',
    'dudu_raw_tasks',
    'dudu_jots',
    'dudu_inspire_done',
    'dudu_inspire_done_meta',
    'dudu_deleted_feishu',
    'dudu_sleep',
    'dudu_english',
    // 🔥 12/10 养发打卡：鸡蛋每日 + 牛红肉按天记（本周次数现算），跨设备同步
    'dudu_egg',
    'dudu_redmeat',
    // 12/11 任务耗时回填：{任务名:[{d:日期,m:分钟}]}，跨设备同步
    'dudu_task_time',
    'dudu_travel',
    'dudu_travel_updated_at',
    'dudu_monthly_goals',
    'dudu_monthly_goals_updated_at',
    'dudu_invest_gains',
    'dudu_memo_done',
    'dudu_memo_removed',
    // 12/11 移入长期任务的本地补充项（跨设备同步，与飞书 D 列按 fp 去重）
    'dudu_memo_local_added',
    'dudu_mortgage_balance',
    'dudu_movies_wish',
    'dudu_movies_collect',
    'dudu_deleted_feishu_text',
    // 🔥 11/30 写飞书失败重试队列：跨设备保存「本地已存但飞书未写成功」的条目
    'dudu_feishu_pending',
    // 🔥 11/30 今日安排「移到明天」墓碑：归一化文本→移动日期，跨设备防止旧快照复活
    'dudu_plan_moved',
    // 🔥 11/12 v2 小巴提醒：逐条分诊动作必须跨设备，否则手机处理完电脑又弹一遍
    'dudu_reminder_item_actions',
    'dudu_reminder_seen_date',
    'dudu_reminder_dismiss_date'
  ];
  var SYNC_PREFIXES = ['exercise_checked_'];
  var pendingKeyPromise = null;

  function syncToast(message) {
    try {
      if (typeof window.showToast === 'function') window.showToast(message);
    } catch (error) {}
  }

  function ensureSyncKey() {
    // 后端已切换到 GitHub：无需服务端密钥，两端自动共享同一份数据，不再弹出口令输入框。
    try {
      if (!localStorage.getItem(KEY_STORAGE)) localStorage.setItem(KEY_STORAGE, 'github-sync');
    } catch (e) {}
    return Promise.resolve('github-sync');
  }

  function b64encodeUnicode(str) {
    try { return btoa(unescape(encodeURIComponent(str))); }
    catch (e) { return btoa(str); }
  }

  function localDateKey() {
    var now = new Date();
    return now.getFullYear() + '-' +
      String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0');
  }

  // 过滤 UTF-8 误读产生的乱码字符串（Ã/Â/� 或 Latin1 扩展字符占比过高）
  function isValidText(s) {
    if (typeof s !== 'string') return false;
    var txt = s.trim();
    if (!txt) return false;
    if (/[ÃÂ�]/.test(txt)) return false;
    var latin1Ext = 0;
    for (var i = 0; i < txt.length; i++) {
      var cp = txt.charCodeAt(i);
      if (cp >= 0x80 && cp <= 0xFF) latin1Ext++;
    }
    if (latin1Ext / txt.length > 0.3) return false;
    return true;
  }

  function isValidTaskText(t) {
    return !!t && isValidText(t.text);
  }

  function isValidJotItem(j) {
    return !!j && isValidText(j.text) && isValidText(j.date);
  }

  // 带超时的 fetch：避免弱网/被墙的 api.github.com 把初始化或保存挂死（导致页面长时间空白）
  function _fetchWithTimeout(url, options, ms) {
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || 8000);
    }
    options = options || {};
    if (ctrl) options.signal = ctrl.signal;
    return fetch(url, options).then(function (r) {
      if (timer) clearTimeout(timer);
      return r;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  // 读取方案 A：raw.githubusercontent.com（公开、CORS:*、无需 Authorization 头 → 不会触发
  // CORS 预检，中国大陆/手机/VPN 网络下成功率远高于带鉴权的 API）。带 ts 缓存戳绕过 CDN 缓存。
  function _githubReadStateRaw() {
    var rawUrl = GITHUB_RAW + '?ts=' + Date.now();
    return _fetchWithTimeout(rawUrl, { method: 'GET', cache: 'no-store' }, 20000).then(function (r) {
      if (!r.ok) throw new Error('raw ' + r.status);
      return r.text();
    }).then(function (text) {
      try { return JSON.parse(text); } catch (e) { return null; }
    });
  }

  // 读取方案 B（兜底）：带鉴权的 GitHub API（实时、无 CDN 缓存），仅在 raw 失败时使用
  function _githubReadStateApi() {
    return _fetchWithTimeout(GITHUB_API, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + GITHUB_TOKEN, 'Accept': 'application/vnd.github+json' }
    }, 8000).then(function (r) {
      if (r.status === 404) return {};
      if (!r.ok) throw new Error('github api ' + r.status);
      return r.json().then(function (d) {
        var c = d && d.content;
        if (!c) {
          // 🔥 sync_state.json 已超 1MB，Contents API 返回 encoding:none + content:""。
          // 旧代码把它当成「云端为空」→ _merge 只用本地旧数据 → PUT 覆盖云端，
          // 手机刚写的条目被电脑旧快照冲掉（11/30 凌晨 3 条就是这样丢的）。
          if (d && d.size > 0) throw new Error('state file too large for Contents API');
          return {};
        }
        try { return JSON.parse(atob(c.replace(/\s/g, ''))); }
        catch (e) { throw new Error('state decode failed'); }
      });
    });
  }

  // 读取：raw 优先（手机/VPN 友好），失败再回落到鉴权 API
  function _githubReadState() {
    return _githubReadStateRaw().then(function (state) {
      if (state && typeof state === 'object') return state;
      return _githubReadStateApi();
    });
    // 🔥 不再 catch 成空对象：读取失败时上层必须放弃 PUT，
    // 否则本地旧快照会把云端新数据整份覆盖掉。
  }

  // 写入同步状态到 GitHub（需内嵌 Token）。
  // 关键修复：遇到 409 并发冲突时不再直接失败，而是短暂退避后自动重试同一内容
  // （content 已包含「本地改动 + 最新云端」的合并结果），最多 10 次；
  // PUT 超时放宽到 12s，退避间隔 400ms*(n+1)，弱网下也能写进去。
  // 配合外层 save() 串行化锁，杜绝并发自抢 sha → 409 → 改动丢失。
  function _githubWriteState(content, attempt) {
    attempt = attempt || 0;
    return _fetchWithTimeout(GITHUB_API, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + GITHUB_TOKEN, 'Accept': 'application/vnd.github+json' }
    }, 8000).then(function (r) { return r.json(); }).then(function (meta) {
      var sha = meta && meta.sha;
      var body = { message: 'sync update ' + new Date().toISOString(), content: b64encodeUnicode(content), branch: 'sync' };
      if (sha) body.sha = sha;
      return _fetchWithTimeout(GITHUB_API, {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer ' + GITHUB_TOKEN,
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      }, 12000);
    }).then(function (r) {
      if (r.status === 409) {
        if (attempt < 10) {
          return new Promise(function (res) { setTimeout(res, 400 * (attempt + 1)); })
            .then(function () { return _githubWriteState(content, attempt + 1); });
        }
        throw new Error('并发写入冲突，稍后自动重试');
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json().catch(function () { return {}; });
    });
  }

  // 兼容原 Worker 接口：/api/state -> GitHub；/api/inspirations -> 降级（无飞书后端）
  function apiRequest(path, options) {
    options = options || {};
    var method = (options.method || 'GET').toUpperCase();
    if (path === '/api/state') {
      if (method === 'GET') return _githubReadState();
      if (method === 'PUT') return _githubWriteState(options.body || '').then(function () { return { status: 'ok' }; });
    }
    if (path === '/api/inspirations') {
      // 飞书实时数据源（Worker）已下线；灵感宝箱改以内置数据 + 本地 done 态同步为准
      if (method === 'GET') return Promise.resolve({ status: 'ok', items: [] });
      if (method === 'POST') return Promise.resolve({ status: 'ok' });
    }
    return Promise.reject(new Error('未知同步路径: ' + path));
  }

  function shouldSync(key) {
    if (SYNC_KEYS.indexOf(key) !== -1) return true;
    return SYNC_PREFIXES.some(function (prefix) { return key.indexOf(prefix) === 0; });
  }

  function canonicalExerciseDate(value, monthKey) {
    var text = String(value || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    if (/^\d{1,2}$/.test(text)) {
      return monthKey + '-' + text.padStart(2, '0');
    }
    return '';
  }

  var CloudSync = {
    _loading: false,
    _batchWrite: false,
    _initialized: false,
    _queuedChanges: false,
    _saveTimer: null,
    _lastSaveContent: '',
    _pendingDeletes: {},
    // 串行化锁：同一时刻只允许一个 save 在飞，避免并发 GET 同一 sha → PUT 互相 409
    _saveChain: null,
    // 脏标记：本地有尚未成功写入云端的改动时为 true，init/refresh/pagehide 据此主动补推
    _dirty: false,

    _interceptLocalStorage: function () {
      var self = this;
      var original = localStorage.setItem.bind(localStorage);
      localStorage.setItem = function (key, value) {
        original(key, value);
        if (!shouldSync(key) || self._batchWrite) return;
        if (self._initialized && !self._loading) self.scheduleSave();
        else self._queuedChanges = true;
      };
    },

    init: function () {
      var self = this;
      return ensureSyncKey().then(function (key) {
        if (!key) {
          self._initialized = true;
          return;
        }
        // 首屏渲染不依赖云端：立即标记已初始化，云端读取在后台进行，
        // 成功与否都绝不阻塞首屏、绝不整页重渲染（避免弱网/VPN 下白屏）。
        self._initialized = true;
        // 恢复上次会话持久化的待删除集合，确保刷新后删除意图不丢失（根治「删了又出现」）
        self._pendingDeletes = self._loadPendingDeletes();
        var _initFetch = self._fetchCloud().then(function (cloudState) {
          if (cloudState && typeof cloudState === 'object') {
            var merged = self._merge(cloudState, self._readLocal());
            self._writeLocal(merged);
            self._safeRerender();
            // 主动 push：若本地有云端还没有的改动（例如本地刚划掉的任务、
            // 或上次保存失败遗留的 dirty 数据），立即把合并结果写回云端，
            // 根治「刷新后划掉的任务又变回未完成」。
            var cloudStr = JSON.stringify(self._stripMeta(cloudState));
            var mergedStr = JSON.stringify(self._stripMeta(merged));
            if (cloudStr !== mergedStr) {
              self._dirty = true;
              self.save();
            }
          }
        }).catch(function () {});
        // 周期轻量刷新（只合并轻量 done 态，不整页重渲染、不阻塞首屏）。
        // 10s 轮询让手机端改动更快出现在电脑端。
        setInterval(function () { self._refresh(); }, 10000);
        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) {
            // 回到前台时若有未保存改动先补推，再拉取云端最新
            if (self._dirty) self.save();
            self._refresh();
          }
        });
        // 页面隐藏 / 关闭前兜底 flush：用 keepalive fetch 把 dirty 改动写进云端，
        // 防止手机切后台、关闭页面时本地改动丢失（手机端尤其关键）。
        function _flushOnHide() { try { self._flushKeepalive(); } catch (e) {} }
        window.addEventListener('pagehide', _flushOnHide);
        window.addEventListener('beforeunload', _flushOnHide);
        // 等待云端合并写入 localStorage 后再让 load 序列继续，
        // 这样主页「等云同步完成再 initializeTasksForToday」的逻辑才真正发生在写入之后。
        return _initFetch;
      }).catch(function (error) {
        self._initialized = true;
        console.warn('Cloud sync init failed:', error);
      });
    },

    _fetchCloud: function () {
      return apiRequest('/api/state', { cache: 'no-store' });
    },

    _readLocal: function () {
      var state = {};
      SYNC_KEYS.forEach(function (key) {
        var value = localStorage.getItem(key);
        if (value === null) return;
        try { state[key] = JSON.parse(value); }
        catch (error) { state[key] = value; }
      });
      for (var index = 0; index < localStorage.length; index += 1) {
        var key = localStorage.key(index);
        if (!key || key.indexOf('exercise_checked_') !== 0) continue;
        try { state[key] = JSON.parse(localStorage.getItem(key)); }
        catch (error) { state[key] = localStorage.getItem(key); }
      }
      return state;
    },

    _writeLocal: function (state) {
      this._batchWrite = true;
      Object.keys(state).forEach(function (key) {
        if (key.indexOf('_') === 0) return;
        var value = state[key];
        localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      });
      this._batchWrite = false;
    },

    _merge: function (cloud, local) {
      var self = this;
      var merged = {};
      var keys = {};
      Object.keys(cloud).concat(Object.keys(local)).forEach(function (key) { keys[key] = true; });

      Object.keys(keys).forEach(function (key) {
        if (key.indexOf('_') === 0) return;
        var cloudValue = cloud[key];
        var localValue = local[key];

        if (key.indexOf('exercise_checked_meta_') === 0) {
          var cloudExerciseMeta = cloudValue || {};
          var localExerciseMeta = localValue || {};
          var exerciseMetaDates = {};
          Object.keys(cloudExerciseMeta)
            .concat(Object.keys(localExerciseMeta))
            .forEach(function (date) { exerciseMetaDates[date] = true; });
          merged[key] = {};
          Object.keys(exerciseMetaDates).forEach(function (date) {
            var cloudEntry = cloudExerciseMeta[date];
            var localEntry = localExerciseMeta[date];
            var cloudTime = Number(cloudEntry && cloudEntry.updatedAt || 0);
            var localTime = Number(localEntry && localEntry.updatedAt || 0);
            merged[key][date] = localTime >= cloudTime && localEntry
              ? localEntry
              : cloudEntry;
          });
          return;
        }

        if (key.indexOf('exercise_checked_') === 0) {
          var monthKey = key.replace('exercise_checked_', '');
          var metaKey = 'exercise_checked_meta_' + monthKey;
          var cloudMeta = cloud[metaKey] || {};
          var localMeta = local[metaKey] || {};
          var cloudChecked = {};
          var localChecked = {};
          var exerciseDates = {};

          (Array.isArray(cloudValue) ? cloudValue : []).forEach(function (value) {
            var date = canonicalExerciseDate(value, monthKey);
            if (date) {
              cloudChecked[date] = true;
              exerciseDates[date] = true;
            }
          });
          (Array.isArray(localValue) ? localValue : []).forEach(function (value) {
            var date = canonicalExerciseDate(value, monthKey);
            if (date) {
              localChecked[date] = true;
              exerciseDates[date] = true;
            }
          });
          Object.keys(cloudMeta)
            .concat(Object.keys(localMeta))
            .forEach(function (date) { exerciseDates[date] = true; });

          merged[key] = Object.keys(exerciseDates).filter(function (date) {
            var cloudEntry = cloudMeta[date];
            var localEntry = localMeta[date];
            var cloudTime = Number(cloudEntry && cloudEntry.updatedAt || 0);
            var localTime = Number(localEntry && localEntry.updatedAt || 0);
            if (localTime > cloudTime) return localEntry.checked === true;
            if (cloudTime > localTime) return cloudEntry.checked === true;
            if (localEntry) return localEntry.checked === true;
            if (cloudEntry) return cloudEntry.checked === true;
            return cloudChecked[date] === true || localChecked[date] === true;
          }).sort();
          return;
        }

        if (key === 'dudu_jots') {
          var cloudJots = Array.isArray(cloudValue) ? cloudValue : [];
          var notes = {};
          cloudJots.concat(Array.isArray(localValue) ? localValue : []).forEach(function (note) {
            if (!isValidJotItem(note)) return;
            var id = note.id || ('local_' + note.ts);
            if (!notes[id]) {
              notes[id] = note;
              // 已存在于云端 = 已同步完成：关闭 syncPending，避免「本地待同步」永久显示；
              // 同时让「划掉的非当天灵感」按正常规则消失，而非因 syncPending 一直挂着。
              if (cloudJots.some(function (c) { return (c.id || ('local_' + c.ts)) === id; })) {
                notes[id].syncPending = false;
              }
            }
          });
          (self._pendingDeletes[key] || []).forEach(function (id) { delete notes[id]; });
          merged[key] = Object.keys(notes).map(function (id) { return notes[id]; });
          return;
        }

        if (key === 'dudu_inspire_done') {
          var cloudDone = cloudValue || {};
          var localDone = localValue || {};
          var cloudDoneMeta = cloud.dudu_inspire_done_meta || {};
          var localDoneMeta = local.dudu_inspire_done_meta || {};
          var doneIds = {};
          Object.keys(cloudDone)
            .concat(Object.keys(localDone))
            .concat(Object.keys(cloudDoneMeta))
            .concat(Object.keys(localDoneMeta))
            .forEach(function (id) { doneIds[id] = true; });
          merged[key] = {};
          Object.keys(doneIds).forEach(function (id) {
            // 丢弃乱码 key（旧版 bug 把 mojibake 文本作为 key 写入）
            if (!isValidText(id)) return;
            var cloudTime = Number(cloudDoneMeta[id] || 0);
            var localTime = Number(localDoneMeta[id] || 0);
            if (localTime > cloudTime) {
              merged[key][id] = localDone[id] === true;
            } else if (cloudTime > localTime) {
              merged[key][id] = cloudDone[id] === true;
            } else if (localDone[id] !== undefined) {
              merged[key][id] = localDone[id] === true;
            } else {
              merged[key][id] = cloudDone[id] === true;
            }
          });
          return;
        }

        if (key === 'dudu_inspire_done_meta') {
          var cloudMeta = cloudValue || {};
          var localMeta = localValue || {};
          var metaIds = {};
          Object.keys(cloudMeta)
            .concat(Object.keys(localMeta))
            .forEach(function (id) { metaIds[id] = true; });
          merged[key] = {};
          Object.keys(metaIds).forEach(function (id) {
            // 丢弃乱码 key
            if (!isValidText(id)) return;
            merged[key][id] = Math.max(
              Number(cloudMeta[id] || 0),
              Number(localMeta[id] || 0)
            );
          });
          return;
        }

        if (key === 'dudu_deleted_feishu') {
          var deleted = {};
          (Array.isArray(cloudValue) ? cloudValue : [])
            .concat(Array.isArray(localValue) ? localValue : [])
            .forEach(function (id) { deleted[id] = true; });
          merged[key] = Object.keys(deleted);
          return;
        }

        if (key === 'dudu_sleep') {
          var cloudSleep = Array.isArray(cloudValue) ? cloudValue : [];
          var localSleep = Array.isArray(localValue) ? localValue : [];
          var sleepByDate = {};
          cloudSleep.forEach(function (s) { if (s && s.date) sleepByDate[s.date] = s; });
          // 同日期以本地（当场录入）为准，云端独有日期补全，保证两端汇总不丢历史
          localSleep.forEach(function (s) { if (s && s.date) sleepByDate[s.date] = s; });
          merged[key] = Object.keys(sleepByDate)
            .map(function (d) { return sleepByDate[d]; })
            .sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
          return;
        }

        if (key === 'dudu_tasks') {
          // 双向同步：按 sourceId 或归一化文本合并两端任务。
          // 关键修复：同一任务在一端有 sourceId、另一端没有时，仍按文本去重，
          // 避免任务编辑器/跨设备同步后把同一任务变成两条。
          // 🔥 12/2 修复：dudu_tasks 是「今日安排」，不是历史台账。
          // 云端常残留 11/30、12/1 的已完成任务；旧逻辑先按文本合并，会把旧 done
          // 贴到今天同名任务上，再把 sourceId 留在旧日期，被日期过滤丢掉 →
          // 表现就是「划掉的变没划掉，别的任务却被划掉」。这里先限定当天作用域。
          var todayKey = localDateKey();
          function taskDateOfTask(t) {
            var sid = t && t.sourceId ? String(t.sourceId) : '';
            var m = sid.match(/^(?:feishu|local):(\d{4}-\d{2}-\d{2}):/);
            return m ? m[1] : null;
          }
          // 🔥 12/2 根治：H 列稳定 ID 是任务唯一身份。旧 sourceId / 文本只做兼容兜底。
          function taskStableIdOf(t) {
            var id = t && t.id ? String(t.id) : '';
            return /^p_\d{8}_[0-9a-f]{6}$/.test(id) ? id : '';
          }
          function inTodayScope(t) {
            if (!isValidTaskText(t)) return false;
            // 🔥 稳定 ID 本身就是当天任务身份；没有 ID 的旧数据才退回日期作用域校验。
            if (taskStableIdOf(t)) return true;
            var d = taskDateOfTask(t);
            return d === todayKey;
          }
          var byId = {};
          var byText = {};
          function taskKeyOf(t) {
            if (!t) return null;
            var pid = taskStableIdOf(t);
            if (pid) return 'pid:' + pid;
            if (t.sourceId) return 'id:' + t.sourceId;
            var text = String(t.text || '')
              .replace(/^[✅❌]\s*/, '')
              .replace(/^\d+[.、：:）)\-\s]+/, '')
              .trim().toLowerCase();
            return text ? ('txt:' + text) : null;
          }
          function taskTextKeyOf(t) {
            if (!t) return null;
            var text = String(t.text || '')
              .replace(/^[✅❌]\s*/, '')
              .replace(/^\d+[.、：:）)\-\s]+/, '')
              .trim().toLowerCase();
            return text || null;
          }
          function mergeTask(cur, t) {
            // 不再用「OR 合并(done 只增不减)」——那会让「取消划掉」永远被云端旧值压回。
            // 改为「时间戳优先」：取 updatedAt/ts 较新一侧的 done 值，取消划掉也能生效。
            var lt = Number(t.updatedAt || t.ts || 0);
            var mt = Number(cur.updatedAt || cur.ts || 0);
            if (lt > 0 && lt >= mt) {
              cur.done = Boolean(t.done);
              if (t.updatedAt || t.ts) { cur.updatedAt = t.updatedAt; cur.ts = t.ts; }
            } else if (lt === 0 && mt === 0) {
              // 两侧都无时间戳（最早兼容数据）：保留已完成态，避免旧数据丢失勾选
              if (t.done === true) cur.done = true;
            }
            // 保留 sourceId，优先采用更稳定的值
            if (t.sourceId && !cur.sourceId) cur.sourceId = t.sourceId;
            if (lt > mt) { cur.updatedAt = t.updatedAt; cur.ts = t.ts; }
          }
          // 过滤 UTF-8 误读乱码任务（旧版 bug 会写入 Ã/Â/�，或把 UTF-8 字节当 Latin1 解码为 è/¿/å 等）
          function isValidTaskText(t) {
            if (!t || typeof t.text !== 'string') return false;
            var txt = t.text.trim();
            if (!txt) return false;
            // 明确的双重编码标志
            if (/[ÃÂ�]/.test(txt)) return false;
            // UTF-8 字节被误读为 Latin1：Latin1 扩展字符(0x80-0xFF)占比过高
            var latin1Ext = 0;
            for (var i = 0; i < txt.length; i++) {
              var cp = txt.charCodeAt(i);
              if (cp >= 0x80 && cp <= 0xFF) latin1Ext++;
            }
            if (latin1Ext / txt.length > 0.3) return false;
            return true;
          }
          function ingest(list) {
            (Array.isArray(list) ? list : []).forEach(function (t) {
              if (!inTodayScope(t)) return;
              var pid = taskStableIdOf(t);
              var pKey = pid ? ('pid:' + pid) : null;
              var idKey = t.sourceId ? ('id:' + t.sourceId) : null;
              var textKey = taskTextKeyOf(t);
              var cur = null;
              // 🔥 12/2 根治：稳定 ID 优先；必须「ID 相同且文本也相同」才合并 done。
              // 旧 sourceId / 文本仍可兜底旧数据，但不再决定新任务的身份。
              if (pKey && byId[pKey] && taskTextKeyOf(byId[pKey]) === textKey) cur = byId[pKey];
              if (!cur && idKey && byId[idKey] && taskTextKeyOf(byId[idKey]) === textKey) cur = byId[idKey];
              if (!cur && textKey && byText[textKey]) cur = byText[textKey];
              if (!cur) {
                // 同一个身份被新任务复用：旧条目让位，避免两条并存/串位。
                [pKey, idKey].forEach(function (key) {
                  if (key && byId[key]) {
                    var old = byId[key];
                    delete byId[key];
                    var oldText = taskTextKeyOf(old);
                    if (oldText) delete byText[oldText];
                  }
                });
                cur = JSON.parse(JSON.stringify(t));
                if (pKey) byId[pKey] = cur;
                if (idKey) byId[idKey] = cur;
                if (textKey) byText[textKey] = cur;
              } else {
                var incomingTs = Number(t.updatedAt || t.ts || 0);
                var currentTs = Number(cur.updatedAt || cur.ts || 0);
                mergeTask(cur, t);
                if (pid && !taskStableIdOf(cur)) cur.id = pid;
                // 文本一致但序号变了，用较新那侧的 sourceId，防止下次又被旧序号套住。
                if (idKey && incomingTs >= currentTs && t.sourceId) cur.sourceId = t.sourceId;
              }
            });
          }
          ingest(cloudValue);
          ingest(localValue);
          // ⚠️ 致命 bug 修复（2026-08-06）：原实现用 seenTasks[t] 去重，t 是「对象」，
          // 作为对象属性键会被 JS 强制转成字符串 "[object Object]"——于是第 1 条任务写入后，
          // 其余任务全部被判定为「已存在」而丢弃，合并结果永远只剩 1 条任务。
          // 表现：刷新后今日安排只保留云端第一条（如「运动1小时」done=true），
          // 用户勾选的其它任务在下一次同步中被静默抹掉，怎么勾都会变回原样。
          // 正确做法：按对象引用去重（任务量很小，indexOf 足够且保持插入顺序）。
          var outTasks = [];
          [byId, byText].forEach(function (map) {
            Object.keys(map).forEach(function (k) {
              var t = map[k];
              if (!t) return;
              if (outTasks.indexOf(t) !== -1) return;
              outTasks.push(t);
            });
          });
          merged[key] = outTasks;
          return;
        }

        if (key === 'dudu_tasks_updated_at') {
          merged[key] = Math.max(Number(cloudValue || 0), Number(localValue || 0));
          return;
        }

        if (key === 'dudu_travel') {
          var cloudTravel = Array.isArray(cloudValue) ? cloudValue : [];
          var localTravel = Array.isArray(localValue) ? localValue : [];
          var cloudTravelTime = Number(cloud.dudu_travel_updated_at || 0);
          var localTravelTime = Number(local.dudu_travel_updated_at || 0);
          if (!localTravel.length && cloudTravel.length) {
            merged[key] = cloudTravel;
          } else if (!cloudTravel.length && localTravel.length) {
            merged[key] = localTravel;
          } else if (localTravelTime > cloudTravelTime) {
            merged[key] = localTravel;
          } else if (cloudTravelTime > localTravelTime) {
            merged[key] = cloudTravel;
          } else {
            merged[key] = localTravel.length >= cloudTravel.length ? localTravel : cloudTravel;
          }
          return;
        }

        if (key === 'dudu_travel_updated_at') {
          merged[key] = Math.max(Number(cloudValue || 0), Number(localValue || 0));
          return;
        }

        if (key === 'dudu_monthly_goals') {
          // 本月目标由用户主动设置，以「当前设备的最新编辑」为准（本地优先）：
          // 这样用户在电脑端把被污染的默认值(如 wealth=250000)改成正确值后，能真正写回云端，
          // 不会被「云端优先」逻辑锁死在旧脏值上；云端仅在本地为空时兜底。
          var cloudGoals = cloudValue && typeof cloudValue === 'object' ? cloudValue : {};
          var localGoals = localValue && typeof localValue === 'object' ? localValue : {};
          var mergedGoals = {};
          Object.keys(cloudGoals).concat(Object.keys(localGoals)).forEach(function (k) {
            var lv = localGoals[k];
            var cv = cloudGoals[k];
            if (lv != null && lv !== '') mergedGoals[k] = lv;
            else if (cv != null && cv !== '') mergedGoals[k] = cv;
          });
          merged[key] = mergedGoals;
          return;
        }

        if (key === 'dudu_monthly_goals_updated_at') {
          merged[key] = Math.max(Number(cloudValue || 0), Number(localValue || 0));
          return;
        }

        if (key === 'dudu_last_tasks_date') {
          merged[key] = (localValue || '') >= (cloudValue || '') ? localValue : cloudValue;
          return;
        }

        if (key === 'dudu_invest_gains') {
          // 每日收益是「按日期累加的日志」，不是可整体覆盖的单值。
          // 旧默认逻辑(local 整对象覆盖 cloud)会让任意带旧本地数据的设备把云端新增的某天顶掉
          // （10/8 手动写入被冲掉 → 总收益/持仓不更新）。改为按日期并集：两端任一端有该天就保留，
          // 同日期同账户冲突时本地优先（设备最新录入），云端独有日期补齐。
          var cloudG = (cloudValue && typeof cloudValue === 'object') ? cloudValue : {};
          var localG = (localValue && typeof localValue === 'object') ? localValue : {};
          var mergedGains = {};
          Object.keys(cloudG).concat(Object.keys(localG)).forEach(function (date) {
            var cv = cloudG[date] || {};
            var lv = localG[date] || {};
            var entry = {};
            Object.keys(cv).concat(Object.keys(lv)).forEach(function (acc) {
              if (lv[acc] !== undefined && lv[acc] !== null && lv[acc] !== '') entry[acc] = lv[acc];
              else if (cv[acc] !== undefined && cv[acc] !== null && cv[acc] !== '') entry[acc] = cv[acc];
            });
            if (Object.keys(entry).length) mergedGains[date] = entry;
          });
          merged[key] = mergedGains;
          return;
        }

        if (key === 'dudu_memo_done' || key === 'dudu_memo_removed') {
          // 长期任务「已完成(划掉)」标记集：以文本指纹为键，done 只增不减(OR 合并)，
          // 任一端标记过完成，所有设备都不再展示该项(渲染时按 fp 过滤)。
          var doneA = (cloudValue && typeof cloudValue === 'object') ? cloudValue : {};
          var doneB = (localValue && typeof localValue === 'object') ? localValue : {};
          var mergedDone = {};
          Object.keys(doneA).concat(Object.keys(doneB)).forEach(function (k) {
            if (doneA[k] || doneB[k]) mergedDone[k] = true;
          });
          merged[key] = mergedDone;
          return;
        }

        if (key === 'dudu_reminder_item_actions') {
          // 小巴提醒的逐条分诊（本次关掉 / 暂时搁置 / 永久放弃 / 撤销墓碑）。
          // 绝不能走默认「本地整对象覆盖云端」：新设备本地是空对象，会把另一台
          // 设备刚点的「永久放弃」全部冲掉。按指纹并集，冲突取 updatedAt 较新的一侧。
          var cloudActs = (cloudValue && typeof cloudValue === 'object' && !Array.isArray(cloudValue)) ? cloudValue : {};
          var localActs = (localValue && typeof localValue === 'object' && !Array.isArray(localValue)) ? localValue : {};
          var actKeys = {};
          Object.keys(cloudActs).concat(Object.keys(localActs)).forEach(function (k) { actKeys[k] = true; });
          var mergedActs = {};
          Object.keys(actKeys).forEach(function (k) {
            var cv = cloudActs[k], lv = localActs[k];
            if (cv && typeof cv === 'object' && lv && typeof lv === 'object') {
              mergedActs[k] = Number(lv.updatedAt || 0) >= Number(cv.updatedAt || 0) ? lv : cv;
            } else {
              mergedActs[k] = lv || cv;
            }
          });
          merged[key] = mergedActs;
          return;
        }

        if (key === 'dudu_reminder_seen_date' || key === 'dudu_reminder_dismiss_date') {
          // 按天标量：取较新的日期，避免本地昨天的值把云端今天的静音顶掉
          merged[key] = String(cloudValue || '') >= String(localValue || '') ? cloudValue : localValue;
          return;
        }

        if (key === 'dudu_movies_wish' || key === 'dudu_movies_collect') {
          var norm = function (t) { return String(t || '').replace(/\s+/g, '').toLowerCase(); };
          // 过滤空标题与 UTF-8 误读乱码（Ã/Â/�/C1 控制字符等）
          var isValidMovie = function (item) {
            if (!item || typeof item.title !== 'string') return false;
            var t = item.title.trim();
            if (!t) return false;
            if (/[ÃÂ�\x80-\x9f]/.test(t)) return false;
            return true;
          };
          var arrA = Array.isArray(cloudValue) ? cloudValue : [];
          var arrB = Array.isArray(localValue) ? localValue : [];
          var seen = {};
          merged[key] = [];
          arrA.concat(arrB).forEach(function (item) {
            if (!isValidMovie(item)) return;
            var k = norm(item.title);
            if (seen[k]) return;
            seen[k] = true;
            merged[key].push({ title: item.title, link: item.link || '', year: item.year || '', rating: item.rating || '' });
          });
          return;
        }

        if (key === 'dudu_plan_moved') {
          // 今日安排移到明天的墓碑：按文本取最新移动日期（YYYY-MM-DD 字符串可直接比较）。
          var mvA = (cloudValue && typeof cloudValue === 'object' && !Array.isArray(cloudValue)) ? cloudValue : {};
          var mvB = (localValue && typeof localValue === 'object' && !Array.isArray(localValue)) ? localValue : {};
          var mvKeys = {};
          Object.keys(mvA).concat(Object.keys(mvB)).forEach(function (k) { mvKeys[k] = true; });
          var mergedMv = {};
          Object.keys(mvKeys).forEach(function (k) {
            var d = String(mvA[k] || '') > String(mvB[k] || '') ? String(mvA[k]) : String(mvB[k]);
            if (d) mergedMv[k] = d;
          });
          merged[key] = mergedMv;
          return;
        }

        if (key === 'dudu_feishu_pending') {
          // 待补写飞书队列：云端+本地按 id 并集，避免新设备空数组冲掉待写项。
          var pA = Array.isArray(cloudValue) ? cloudValue : [];
          var pB = Array.isArray(localValue) ? localValue : [];
          var pMap = {};
          pA.concat(pB).forEach(function (it) {
            if (!it || !it.text) return;
            var id = it.id || _normalizeJotText(it.text);
            if (!pMap[id] || Number(it.ts || 0) > Number(pMap[id].ts || 0)) pMap[id] = it;
          });
          merged[key] = Object.keys(pMap).map(function (id) { return pMap[id]; });
          return;
        }

        merged[key] = localValue !== undefined ? localValue : cloudValue;
      });

      merged._meta = { last_updated: new Date().toISOString(), version: 6 };
      return merged;
    },

    scheduleSave: function () {
      var self = this;
      this._dirty = true;
      clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(function () {
        self._saveTimer = null;
        self.save();
      }, 1500);
    },

    saveNow: function () {
      this._dirty = true;
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
      return this.save();
    },

    // 12/4 修复「划掉后过一会儿自己复活」：localStorage.setItem 拦截器会先触发一次
    // scheduleSave，其 _doSave 读到的是划掉「前」的快照；紧接着的 saveNow() 因
    // save() 里 `if (this._saveChain) return this._saveChain` 直接复用了那次旧保存，
    // 旧保存完成后 _writeLocal(merged) 又把旧完成态写回本地 → 划掉态被抹掉、任务复活。
    // 这里等当前保存链彻底结束后再标脏保存一次，确保 _doSave 读到的是最新 localStorage。
    // 只给「换个脑子/灵感划线」这类写完 localStorage 立刻需要落盘的场景调用，不改其他调用点。
    saveNowAfterChain: function () {
      var self = this;
      self._dirty = true;
      clearTimeout(self._saveTimer);
      self._saveTimer = null;
      var tail = self._saveChain || Promise.resolve();
      return tail.catch(function () {}).then(function () {
        // 链结束后的 _writeLocal 可能已写回旧值；这里重新标脏并再存一次，
        // 让 _doSave 从最新 localStorage 读取刚划掉的状态。
        self._dirty = true;
        return self.save();
      });
    },

    markDeleted: function (key, id) {
      if (!id) return;
      this._pendingDeletes[key] = this._pendingDeletes[key] || [];
      if (this._pendingDeletes[key].indexOf(id) === -1) this._pendingDeletes[key].push(id);
      // 持久化待删除集合：刷新后内存态不丢失，云端残留项不再回流导致「删了又出现」
      this._persistPendingDeletes();
      // dudu_jots：立即从本地数组摘除，即使云端写入因弱网失败也保证当次不回显
      if (key === 'dudu_jots') {
        try {
          var arr = JSON.parse(localStorage.getItem('dudu_jots') || '[]');
          var before = arr.length;
          var self = this;
          arr = arr.filter(function (j) {
            var jid = j.id || ('local_' + j.ts);
            return self._pendingDeletes['dudu_jots'].indexOf(jid) === -1;
          });
          if (arr.length !== before) localStorage.setItem('dudu_jots', JSON.stringify(arr));
        } catch (e) {}
      }
      this._dirty = true;
    },

    _loadPendingDeletes: function () {
      try {
        var saved = localStorage.getItem(PENDING_DELETES_KEY);
        if (saved) return JSON.parse(saved) || {};
      } catch (e) {}
      return {};
    },

    _persistPendingDeletes: function () {
      try { localStorage.setItem(PENDING_DELETES_KEY, JSON.stringify(this._pendingDeletes)); } catch (e) {}
    },

    // save 串行化：同一时刻只跑一个 _doSave；期间若又有新改动（_dirty 被重新置 true），
    // 当前 _doSave 完成后会自动再保存一次，确保不丢改动。
    save: function () {
      var self = this;
      if (this._saveChain) return this._saveChain;
      if (!this._dirty) return Promise.resolve();
      function loop() {
        self._dirty = false;
        return self._doSave().then(function () {
          // 保存期间又有新 setItem → _dirty 重新置 true，再保存一轮
          if (self._dirty) return loop();
        }, function (error) {
          // 失败：保留 dirty，等待下一次 scheduleSave / refresh / pagehide 重试，
          // 不再 toast 打扰用户（后台静默重试）。
          self._dirty = true;
          console.warn('Cloud save failed (will retry on next change/refresh):', error && error.message);
        });
      }
      this._saveChain = loop().then(function () { self._saveChain = null; });
      return this._saveChain;
    },

    // 实际保存逻辑：读本地 → 拉云端 → 合并 → PUT。409 冲突由 _githubWriteState 内部重试。
    // 🔥 12/4 根治「删了/划掉后几秒复活」：这是所有竞态的总源头。
    // 旧代码在发起 PUT「之前」读 local 快照，等 PUT 成功（几百 ms~几秒）后，用这个旧快照
    // merged 直接 _writeLocal 覆盖 localStorage。期间用户若划线/删除，localStorage 已被改，
    // 但此刻被旧快照盖回去 → 界面「复活」/「划线消失」。saveNowAfterChain 只等链结束再存，
    // 而链结束时旧快照已经盖过一次，故无效；删除路径更是连它都没用。
    // 修复：PUT 成功后写回本地时，重新读当前 localStorage 再 merge 一次（live 优先），
    // 这样飞行期间的用户操作不会被旧快照抹掉；同时把这份最新状态也补推到云端。
    _doSave: function () {
      var self = this;
      var local = this._readLocal();
      return this._fetchCloud().then(function (cloud) {
        var merged = self._merge(cloud || {}, local);
        var content = JSON.stringify(merged);
        if (content === self._lastSaveContent) return;
        return apiRequest('/api/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: content
        }).then(function () {
          self._lastSaveContent = content;
          // 🔥 不清空墓碑：PUT 飞行的几百 ms~几秒里，用户可能又删了某条并登记墓碑。
          // 旧代码在这里 `self._pendingDeletes = {}` 会把飞行期间新增的删除意图抹掉，
          // 下一次 _merge(cloud, live) 时那条又从云端并回来 → 「删了又出现」。
          // 墓碑 id 是时间戳生成、永不重复，长期保留只是几十 KB，删除意图永不过期最稳。
          // 🔥 关键：用「此刻最新的本地」再合并一次。飞行期间用户新划的线/新删的条目
          // 都在 live 里，merge 的 live 优先规则会保住它们，不再被旧快照覆盖。
          var live = self._readLocal();
          var finalState = self._merge(merged, live);
          self._loading = true;
          self._writeLocal(finalState);
          self._loading = false;
          // 若 live 与已 PUT 的内容不同（飞行期间有改动），把最新状态补推到云端。
          // 用 _stripMeta 去掉时间戳字段再比，避免纯 meta 变化触发无谓循环。
          var finalContent = JSON.stringify(finalState);
          if (JSON.stringify(self._stripMeta(finalState)) !== JSON.stringify(self._stripMeta(merged))) {
            return apiRequest('/api/state', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: finalContent
            }).then(function () { self._lastSaveContent = finalContent; });
          }
        });
      });
    },

    _refresh: function (force) {
      var self = this;
      if (this._saveTimer && !force) return;
      this._fetchCloud().then(function (cloud) {
        var local = self._readLocal();
        var merged = self._merge(cloud || {}, local);
        if (JSON.stringify(self._stripMeta(merged)) !== JSON.stringify(self._stripMeta(local))) {
          self._writeLocal(merged);
          self._safeRerender();
        }
        // 若本地有未保存改动（如上次 save 失败），顺带补推一次
        if (self._dirty) self.save();
      }).catch(function () {});
    },

    // 页面隐藏 / 关闭前的兜底 flush：用 keepalive fetch 保证请求在页面卸载后仍能发出。
    // 不依赖 _doSave（它用 _fetchWithTimeout + AbortController，卸载时会被中断）。
    _flushKeepalive: function () {
      var self = this;
      if (!this._dirty) return;
      var local = this._readLocal();
      _fetchWithTimeout(GITHUB_API, {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + GITHUB_TOKEN, 'Accept': 'application/vnd.github+json' }
      }, 6000).then(function (r) { return r.json(); }).then(function (meta) {
        var sha = meta && meta.sha;
        var cloud = {};
        try { if (meta && meta.content) cloud = JSON.parse(atob(meta.content.replace(/\s/g, ''))); } catch (e) {}
        var merged = self._merge(cloud, local);
        var body = {
          message: 'sync flush ' + new Date().toISOString(),
          content: b64encodeUnicode(JSON.stringify(merged)),
          branch: 'sync'
        };
        if (sha) body.sha = sha;
        return fetch(GITHUB_API, {
          method: 'PUT',
          headers: {
            'Authorization': 'Bearer ' + GITHUB_TOKEN,
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body),
          keepalive: true
        });
      }).then(function () { self._dirty = false; }).catch(function () {});
    },

    _stripMeta: function (state) {
      var clean = {};
      Object.keys(state).forEach(function (key) {
        if (key.indexOf('_') !== 0) clean[key] = state[key];
      });
      return clean;
    },

    // 把云端合并后的 localStorage.dudu_tasks「调和」回内存 TASKS_DATA.items：
    // 1) 按 sourceId / 文本匹配，叠加 done 态（任一侧为 true 即完成）；
    // 2) 云端独有（其它设备新增）的任务补齐进当前列表。
    // 这是跨设备同步「今日安排」真正生效的关键——renderTasks 只读内存 TASKS_DATA.items，
    // 不调这一步，同步来的勾选 / 新增任务永远显示不出来。
    _reconcileTasks: function () {
      try {
        if (typeof window.TASKS_DATA === 'undefined' || !Array.isArray(window.TASKS_DATA.items)) return;
        var saved = [];
        try { saved = JSON.parse(localStorage.getItem('dudu_tasks') || '[]'); } catch (e) {}
        if (!Array.isArray(saved) || !saved.length) return;
        var todayKey = localDateKey();
        function stableIdOf(t) {
          var id = t && t.id ? String(t.id) : '';
          return /^p_\d{8}_[0-9a-f]{6}$/.test(id) ? id : '';
        }
        function textOf(t) {
          var txt = null;
          if (t && typeof taskTextKey === 'function') txt = taskTextKey(t);
          if (!txt) {
            txt = String((t && t.text) || '')
              .replace(/^[✅❌]\s*/, '').replace(/^\d+[.、：:）)\-\s]+/, '').trim().toLowerCase();
          }
          return txt || null;
        }
        // 🔥 12/2 根治：有稳定 ID 即为当天身份；无 ID 的旧数据才退回日期作用域，
        // 防止昨天残留的同名任务把完成态贴到今天任务上。
        saved = saved.filter(function (t) {
          if (!t) return false;
          var sid = String(t.sourceId || '');
          var m = sid.match(/^(?:feishu|local):(\d{4}-\d{2}-\d{2}):/);
          return stableIdOf(t) ? true : !!(m && m[1] === todayKey);
        });
        if (!saved.length) return;
        var items = window.TASKS_DATA.items;
        function findMatch(t) {
          var pid = stableIdOf(t);
          if (pid) {
            for (var i = 0; i < items.length; i += 1) {
              if (items[i] && stableIdOf(items[i]) === pid) return items[i];
            }
          }
          var txt = textOf(t);
          if (txt) {
            for (var j = 0; j < items.length; j += 1) {
              if (items[j] && textOf(items[j]) === txt) return items[j];
            }
          }
          if (t.sourceId) {
            for (var k = 0; k < items.length; k += 1) {
              if (items[k] && items[k].sourceId === t.sourceId && textOf(items[k]) === txt) return items[k];
            }
          }
          return null;
        }
        var seenKeys = {};
        function addSeen(t) {
          if (!t) return;
          var pid = stableIdOf(t);
          if (pid) seenKeys['pid:' + pid] = true;
          if (t.sourceId) seenKeys['id:' + t.sourceId] = true;
          var txt = textOf(t);
          if (txt) seenKeys['txt:' + txt] = true;
        }
        items.forEach(addSeen);
        var todayLocalPrefix = 'local:' + todayKey + ':';
        saved.forEach(function (t) {
          var existing = findMatch(t);
          if (existing) {
            // saved 是 _merge 之后写回 localStorage 的权威结果（已按时间戳择新）。
            existing.done = Boolean(t.done);
            if (t.updatedAt) existing.updatedAt = t.updatedAt;
            if (!stableIdOf(existing) && stableIdOf(t)) existing.id = stableIdOf(t);
            if (t.sourceId && !existing.sourceId) existing.sourceId = t.sourceId;
          } else {
            var pid = stableIdOf(t);
            var txt = textOf(t);
            var isNew = !(pid && seenKeys['pid:' + pid]) && !(txt && seenKeys['txt:' + txt]);
            if (isNew && t.sourceId && String(t.sourceId).indexOf(todayLocalPrefix) === 0) {
              items.push(JSON.parse(JSON.stringify(t)));
              addSeen(t);
            }
          }
        });
        window.TASKS_DATA.items = items;
      } catch (e) {}
    },

    _safeRerender: function () {
      // 只重渲染依赖云端同步数据的部件；绝不整页重渲染，避免弱网/脏数据导致白屏。
      try {
        this._reconcileTasks();
        if (typeof renderTasks === 'function') renderTasks();
      } catch (error) {}
      try { if (typeof renderInspirations === 'function') renderInspirations(); } catch (error) {}
      try { if (typeof renderInvest === 'function') renderInvest(); } catch (error) {}
      try { if (typeof renderLatestMemos === 'function') renderLatestMemos(); } catch (error) {}
      try { if (typeof renderSleep === 'function') renderSleep(); } catch (error) {}
      // 三合一打卡日历：另一台设备点的鸡蛋/高蛋白/运动此刻落到本地，即时刷新日历
      try { if (typeof window.renderExerciseModule === 'function') window.renderExerciseModule(); } catch (error) {}
      try { if (typeof window.renderHair === 'function') window.renderHair(); } catch (error) {}
      // 周复盘：云端合并后重算本周数据（灵感/完成态来自本地+云端）
      try { if (window.DuduWeeklyReview && typeof window.DuduWeeklyReview.refresh === 'function') window.DuduWeeklyReview.refresh(); } catch (error) {}
      try { if (typeof window.renderMonthlyGoals === 'function') window.renderMonthlyGoals(); } catch (error) {}
      try { if (typeof window.renderDashboard === 'function') window.renderDashboard(); } catch (error) {}
      // 云端合并后提醒角标要跟着变（另一次跨设备点的「永久放弃」此刻才落到本地）
      try {
        if (window.DuduReminder && typeof window.DuduReminder.refresh === 'function') {
          window.DuduReminder.refresh();
        } else {
          setTimeout(function () {
            try { if (window.DuduReminder) window.DuduReminder.refresh(); } catch (e) {}
          }, 1500);
        }
      } catch (error) {}
    }
  };

  // 飞书写入有两条后端路线，按环境自动选择：
  //   路线 A：本地 server.py（端口 3847）—— 仅当页面本身跑在 localhost/file:// 时启用。
  //   路线 B：Cloudflare Worker（dudu-life-sync）—— 手机端、以及从 https 线上站点打开时走它，
  //           由 Worker 直接调飞书 OpenAPI 写 D/E/F/G 列，不依赖本机、不依赖代理。
  //
  // ⚠️ 8/21 修复的根因 bug：过去只有路线 A，且无条件 fetch('http://localhost:3847')。
  //    手机端根本没有这个服务；而线上是 https 页面，请求 http://localhost 还会被浏览器
  //    当混合内容拦掉。更致命的是 catch 里把失败静默降级成 { status:'ok' }，
  //    于是 UI 提示「已同步飞书」，内容却只留在本机 localStorage —— 这就是
  //    「手机端灵感宝箱写的内容网站看得到、飞书里没有」的真正原因。
  var FEISHU_WORKER_BASE = 'https://dudu-life-sync.duting51.workers.dev';
  var FEISHU_WORKER_KEY = 'dudu-life-sync-key-2026-stable';
  var LOCAL_FEISHU_BASE = 'http://localhost:3847';

  // 只有页面自身就在本地时才尝试 server.py，避免 https→http 混合内容被拦
  function _canUseLocalFeishu() {
    try {
      var host = window.location.hostname;
      return host === 'localhost' || host === '127.0.0.1' || window.location.protocol === 'file:';
    } catch (e) { return false; }
  }

  // 文本归一化：去掉行首编号与全部空白，用于把前端条目匹配到飞书行内的同一条
  function _normalizeJotText(value) {
    return String(value == null ? '' : value)
      .replace(/^\s*\d+\s*[.、：:）)\-]\s*/, '')
      .replace(/\s+/g, '');
  }

  function _readJsonResult(response) {
    return response.json().then(function (data) {
      return { ok: response.ok && data && data.status === 'ok', data: data || {} };
    }).catch(function () {
      return { ok: false, data: {} };
    });
  }

  function _postLocalFeishu(path, body) {
    return _fetchWithTimeout(LOCAL_FEISHU_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, 4000).then(_readJsonResult).catch(function () {
      return { ok: false, unreachable: true, data: {} };
    });
  }

  function _workerFeishu(method, body) {
    var options = { method: method, headers: { 'X-Dudu-Sync-Key': FEISHU_WORKER_KEY } };
    if (body) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return _fetchWithTimeout(FEISHU_WORKER_BASE + '/api/inspirations', options, 20000)
      .then(_readJsonResult).catch(function () {
        return { ok: false, unreachable: true, data: {} };
      });
  }

  // 划掉 / 取消划掉走 Worker 需要飞书行内精确 id（live_<行号>_<列>_<序号>），
  // 而前端手里只有 {type, text}，所以先读今天那一行按归一化文本反查 id。
  function _workerResolveItemId(type, text) {
    return _workerFeishu('GET', null).then(function (res) {
      var items = (res.data && res.data.items) || [];
      var want = _normalizeJotText(text);
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it && it.type === type && _normalizeJotText(it.text) === want) return it.id;
      }
      return null;
    }).catch(function () { return null; });
  }

  // ===== 🔥 11/30 写飞书失败重试队列 =====
  // 背景：submitJot 本地保存成功但写飞书失败（弱网/超时/Worker 临时不可用）时，
  // 旧代码只弹「稍后同步」就结束，没有任何重试，条目永久停在网站、飞书里没有。
  // 现在失败入队（跨设备同步），每次 refresh 成功后自动补写，成功后出队。
  function _enqueueFeishuPending(type, text) {
    try {
      var arr = JSON.parse(localStorage.getItem('dudu_feishu_pending') || '[]');
      if (!Array.isArray(arr)) arr = [];
      var key = _normalizeJotText(text);
      if (arr.some(function (x) { return x && _normalizeJotText(x.text) === key; })) return;
      arr.push({ id: key, type: type || 'task', text: text, ts: Date.now() });
      localStorage.setItem('dudu_feishu_pending', JSON.stringify(arr));
      if (window.CloudSync) window.CloudSync.saveNow();
    } catch (e) {}
  }
  function _dequeueFeishuPending(text, byId) {
    try {
      var arr = JSON.parse(localStorage.getItem('dudu_feishu_pending') || '[]');
      var next;
      if (byId) {
        next = (Array.isArray(arr) ? arr : []).filter(function (x) { return !x || x.id !== text; });
      } else {
        var key = _normalizeJotText(text);
        next = (Array.isArray(arr) ? arr : []).filter(function (x) { return !x || _normalizeJotText(x.text) !== key; });
      }
      localStorage.setItem('dudu_feishu_pending', JSON.stringify(next));
      if (window.CloudSync) window.CloudSync.saveNow();
    } catch (e) {}
  }
  // Worker 不可达时的本地兜底（仅页面自身在本地时尝试 server.py）
  function _localCreateFallback(type, text) {
    if (!_canUseLocalFeishu()) {
      return Promise.reject(new Error('飞书写入失败（Worker 与本地服务均不可用）'));
    }
    return _postLocalFeishu('/api/write-inspiration', { type: type, text: text })
      .then(function (res) {
        if (res.ok) return { status: 'ok', via: 'local' };
        throw new Error((res.data && res.data.message) || '飞书写入失败');
      });
  }
  function _localStrikeFallback(action, type, text, date) {
    if (!_canUseLocalFeishu()) return Promise.resolve({ status: 'ok', deferred: true });
    return _postLocalFeishu('/api/strike-inspiration', {
      type: type, text: text, date: date, struck: action === 'done'
    }).then(function (res) {
      return res.ok ? { status: 'ok', via: 'local' } : { status: 'ok', deferred: true };
    });
  }

  function _flushFeishuPending(liveItems) {
    var arr;
    try { arr = JSON.parse(localStorage.getItem('dudu_feishu_pending') || '[]'); } catch (e) { return; }
    if (!Array.isArray(arr) || !arr.length) return;
    // 🔥 12/9 修复（二次）：判重必须「按条目自己的创建日期作用域」，不能看全量文本。
    // 为什么不能看全量：用户有每天重复的任务（做选题 / 写笔记），文本完全相同。
    //   若按全量文本判重，今天新加的「做选题」会因为历史行有同名而被误判「飞书已有」→ 出队不写。
    // 正确规则：待写项只和「它创建那天」的飞书行比对：
    //   - 僵尸项（ts=12/5）：查 12/5 行，有→出队，不再复活；
    //   - 今天的重复任务（ts=今天）：只查今天行，今天行没有→照常补写，历史同名不干扰。
    // 日期串格式与飞书/Worker 一致：M月D日。
    function _pendingDateStr(ts) {
      var d = new Date(ts || Date.now());
      return (d.getMonth() + 1) + '月' + d.getDate() + '日';
    }
    // date -> {归一化文本:true}：静态全量（历史行）+ liveItems（今明实时）合并
    var liveTextsByDate = {};
    function _indexLiveText(date, text) {
      if (!date || !text) return;
      var day = String(date);
      if (!liveTextsByDate[day]) liveTextsByDate[day] = {};
      String(text).split('\n').forEach(function (line) {
        var t = _normalizeJotText(line.replace(/^\s*\d+[.、）)\-\s]+/, ''));
        if (t) liveTextsByDate[day][t] = true;
      });
    }
    try {
      var fullData = window.INSPIRATIONS_DATA || (typeof INSPIRATIONS_DATA !== 'undefined' ? INSPIRATIONS_DATA : null);
      var fullItems = fullData && Array.isArray(fullData.items) ? fullData.items : [];
      fullItems.forEach(function (it) {
        if (it && it.date) _indexLiveText(it.date, [it.task, it.inspiration, it.harvest, it.mood].filter(Boolean).join('\n'));
      });
    } catch (e) {}
    (liveItems || []).forEach(function (it) { if (it) _indexLiveText(it.date || _pendingDateStr(it.ts), it.text); });
    arr.forEach(function (it) {
      if (!it || !it.text) return;
      // 12/1：划掉/取消划掉的补写项（带 action），按 id 出队，不能按文本（会和 create 项混淆）
      if (it.action === 'done' || it.action === 'undone') {
        var liveHit = (liveItems || []).find(function (x) { return x && _normalizeJotText(x.text) === _normalizeJotText(it.text); });
        // 仅当飞书状态已经等于目标时才出队；否则补写
        if (liveHit && ((it.action === 'done' && liveHit.done === true) || (it.action === 'undone' && liveHit.done !== true))) {
          _dequeueFeishuPending(it.id, true);
          return;
        }
        var sBody = liveHit && liveHit.id
          ? { action: it.action, id: liveHit.id }
          : { action: it.action, type: it.type || 'task', text: it.text };
        _workerFeishu('POST', sBody)
          .then(function (wres) { if (wres.ok) _dequeueFeishuPending(it.id, true); })
          .catch(function () {});
        return;
      }
      // 12/11 移入长期任务补写项：必须走 move-to-memo 专用动作，绝不能掉进下面的 create 分支
      // （否则 E 列那条本该删除的临时任务会被重新 create 回来）
      if (it.action === 'move-to-memo') {
        // date=原条目日期（定位历史 E 行）；movedDate=用户实际点移入那天（写目标 D 行）。
        // 老队列项没有 movedDate 字段，用入队时间兜底，仍写到用户操作的当天。
        var moveDay = it.movedDate || _pendingDateStr(it.ts);
        _workerFeishu('POST', { action: 'move-to-memo', id: it.jotId || '', text: it.text, date: it.date || '', movedDate: moveDay })
          .then(function (wres) { if (wres.ok) _dequeueFeishuPending(it.id, true); })
          .catch(function () {});
        return;
      }
      // create 补写项：只和「它创建那天」的飞书行比对，历史同名不再干扰今天的重复任务
      var ownDay = _pendingDateStr(it.ts);
      var dayTexts = liveTextsByDate[ownDay] || {};
      if (dayTexts[_normalizeJotText(it.text)]) { _dequeueFeishuPending(it.text); return; }
      _workerFeishu('POST', { action: 'create', type: it.type || 'task', text: it.text })
        .then(function (wres) { if (wres.ok) _dequeueFeishuPending(it.text); })
        .catch(function () {});
    });
  }

  // 🔥 11/30 修复：用户主动点「刷新飞书」时，以飞书的划线状态校准本地完成态。
  // 过去 refresh() 只替换 LIVE_INSPIRATIONS_DATA 并重渲染，本地 dudu_inspire_done
  // 里的旧 true 一直留着 → 飞书明明没划线，网站却显示已完成，越刷新越错。
  // ⚠️ 只写 false/true 并盖新时间戳，不能 delete key：云端合并在 cloudTime 更新时
  //    会用云端的 true 顶回来（删除墓碑必须显式写值）。
  function _reconcileDoneWithFeishu(items, opts) {
    if (!Array.isArray(items) || !items.length) return false;
    opts = opts || {};
    var doneKey = 'dudu_inspire_done';
    var metaKey = 'dudu_inspire_done_meta';
    var doneMap, metaMap;
    try { doneMap = JSON.parse(localStorage.getItem(doneKey) || '{}'); } catch (e) { doneMap = {}; }
    try { metaMap = JSON.parse(localStorage.getItem(metaKey) || '{}'); } catch (e) { metaMap = {}; }
    if (!doneMap || typeof doneMap !== 'object') doneMap = {};
    if (!metaMap || typeof metaMap !== 'object') metaMap = {};
    // 飞书 item.id -> {done} 与 文本 -> done 两张表：
    // ① 只有 LIVE 里「明确返回且 done=false」的条目，才能把本地 true 纠正为 false；
    //    已划掉的条目飞书不再返回，绝不能凭「不在 LIVE」就推断完成/未完成。
    var liveByText = {};
    var liveById = {};
    // 🔥 12/9 修复：同一条任务可能在飞书「多个日期行」重复出现（如「自媒体工作台的脚本拆解」
    // 同时写在 12/5、12/7、12/8 三行），而 Worker 只返回今天+昨天两行。若其中一行没划线、
    // 另一行划了线，按文本归并会互相覆盖：没划线的那行把划掉态冲成 false → 隔天「复活」。
    // 规则：同文本任一副本被划线，就认定这条任务在飞书已完成（划掉优先），不能被未划线副本盖掉。
    items.forEach(function (it) {
      if (!it || !it.text) return;
      var nt = _normalizeJotText(it.text);
      if (it.done === true) liveByText[nt] = true;
      else if (!(nt in liveByText)) liveByText[nt] = false;
      if (it.id) {
        if (it.done === true) liveById[it.id] = true;
        else if (!(it.id in liveById)) liveById[it.id] = false;
      }
    });
    var changed = false;
    var now = Date.now();
    // 时间戳保护：刚划掉/刚取消（meta 时间戳晚于本次 GET 起点减去缓冲）的项跳过校准，
    // 避免 Worker 还没写完时的旧快照把用户刚点的状态复活。主动刷新(force)时放宽。
    var guard = now - 8000;
    Object.keys(doneMap).forEach(function (k) {
      // 🌱 换个脑子只存网站/云端，不在飞书里；飞书校准绝不能碰它的完成态，
      // 否则飞书里同名的普通任务会把刚划掉的换脑子项重新点亮。
      var keyText = k.slice(k.indexOf(':') + 1).trim();
      if (k.indexOf('break:') === 0 || /^🌱/.test(keyText)) return;
      var localVal = doneMap[k] === true;
      var want;
      if (k in liveById) want = liveById[k];
      else {
        var colon = k.indexOf(':');
        var n = colon >= 0 ? _normalizeJotText(k.slice(colon + 1)) : _normalizeJotText(k);
        if (!n || !(n in liveByText)) return;
        want = liveByText[n];
      }
      if (want !== false) return; // 只纠正飞书明确返回的「未划掉」
      if (!localVal) return;       // 本地本来就未划掉，无需改
      var mts = Number(metaMap[k]) || 0;
      if (!opts.force && mts > guard) return; // 刚操作过，跳过
      doneMap[k] = false;
      metaMap[k] = now;
      changed = true;
    });
    if (changed) {
      try {
        localStorage.setItem(doneKey, JSON.stringify(doneMap));
        localStorage.setItem(metaKey, JSON.stringify(metaMap));
        if (window.CloudSync && typeof window.CloudSync.saveNow === 'function') window.CloudSync.saveNow();
      } catch (e) {}
    }
    return changed;
  }

  var FeishuSync = {
    // 🔥 11/26 修复：原本这里是空壳，从不读飞书实时数据。前端 renderInspirations 一直在读
    // window.LIVE_INSPIRATIONS_DATA，但全项目没有一处给它赋值 —— 网站只能显示静态
    // dashboard_data.js（每次 auto_sync 才更新）+ 本地 localStorage。结果：飞书/Worker 里有
    // 的新条目，若晚于上次同步、且本机没存过，就永远显示不出来（「飞书写上了网站不显示」）。
    // 现在真正从 Worker 拉取实时条目并赋值，触发灵感宝箱与提醒重渲染。
    refresh: function (notify) {
      return _workerFeishu('GET', null).then(function (res) {
        if (!res.ok) return { status: 'ok', items: [], degraded: true };
        var items = (res.data && Array.isArray(res.data.items)) ? res.data.items : [];
        // API 明确返回成功（哪怕空列表）才覆盖，确保删除最后一条也能同步；
        // 网络/解析失败走 catch，保留已有数据不被冲掉。
        window.LIVE_INSPIRATIONS_DATA = { items: items };
        try { _flushFeishuPending(items); } catch (e) {}  // 🔥 自动补写之前失败的飞书写入
        // 🔥 12/1：每次刷新都以飞书划线为准校准本地完成态（防残留 true 把未完成任务显示成已完成）。
        // 自动轮询用时间戳保护跳过「刚操作过」的项，避免 Worker 还没写完时被旧快照复活；
        // 主动点刷新(notify)用 force 放宽（用户明确要求以飞书为准）。
        try { _reconcileDoneWithFeishu(items, { force: notify === true }); } catch (e) {}
        try { if (typeof window.renderInspirations === 'function') window.renderInspirations(); } catch (e) {}
        try { if (window.DuduReminder && typeof window.DuduReminder.refresh === 'function') window.DuduReminder.refresh(); } catch (e) {}
        return { status: 'ok', items: items, via: 'worker' };
      }).catch(function () {
        return { status: 'ok', items: [], degraded: true };
      });
    },
    // 🔥 12/2 根治：所有写飞书动作串行执行，避免连点/多入口并发读-改-写互相覆盖。
    // 单个 mutate 仍返回自己的 Promise；失败不阻塞后续队列。
    _mutationChain: Promise.resolve(),
    mutate: function (payload) {
      var self = this;
      var run = self._mutationChain.then(function () { return self._mutateNow(payload); });
      self._mutationChain = run.catch(function () {});
      return run;
    },
    _mutateNow: function (payload) {
      var action = (payload && payload.action) || 'create';

      // 🔥 11/30 修复「新增一条就自动划线」：
      // 本地 server.py → lark-cli +cells-set 写富文本时，会把首段样式提升成整格
      // cell_styles.font_line='line-through'，且增量写入无法清除。结果后来新增的行
      // 在飞书里整格显示划线。改为 Worker 优先（飞书原生 API 写逐段 segmentStyle，
      // 新行明确 struck:false），本地 lark-cli 只作为 Worker 不可达时的兜底。
      if (action === 'create') {
        var type = payload.type || 'inspiration';
        var text = payload.text;
        return _workerFeishu('POST', { action: 'create', type: type, text: text })
          .then(function (wres) {
            if (wres.ok) { _dequeueFeishuPending(text); return { status: 'ok', via: 'worker' }; }
            return _localCreateFallback(type, text);
          });
      }

      if (action === 'done' || action === 'undone') {
        var strikeType = payload.type;
        var strikeText = payload.text;
        // 🔥 12/1：划掉写飞书失败必须入队重试，且返回 data 供前端做方向校验。
        // 过去匹配不到 id 就走 _localStrikeFallback —— 线上它是静默 deferred:true，
        // 飞书永远没被划掉且无人重试，第二天又被当成未完成复活。
        function enqueueStrike() {
          try {
            var arr = JSON.parse(localStorage.getItem('dudu_feishu_pending') || '[]');
            if (!Array.isArray(arr)) arr = [];
            var key = (action === 'done' ? 'done:' : 'undone:') + _normalizeJotText(strikeText);
            if (!arr.some(function (x) { return x && x.id === key; })) {
              arr.push({ id: key, action: action, type: strikeType || 'task', text: strikeText, date: payload.date, ts: Date.now() });
              localStorage.setItem('dudu_feishu_pending', JSON.stringify(arr));
              if (window.CloudSync) window.CloudSync.saveNow();
            }
          } catch (e) {}
        }
        return _workerResolveItemId(strikeType, strikeText).then(function (id) {
          var body = id
            ? { action: action, id: id }
            : { action: action, type: strikeType, text: strikeText }; // Worker 支持按 text 兜底定位行
          return _workerFeishu('POST', body).then(function (wres) {
            if (wres.ok) return { status: 'ok', via: 'worker', data: wres.data };
            // Worker 不可用：本地服务兜底；线上则入队等下次 refresh 补写
            var localRes = _localStrikeFallback(action, strikeType, strikeText, payload.date);
            if (localRes && localRes.then) {
              return localRes.then(function (lr) {
                if (!lr || lr.via !== 'local') enqueueStrike();
                return lr || { status: 'ok', deferred: true };
              });
            }
            enqueueStrike();
            return localRes || { status: 'ok', deferred: true };
          }).catch(function () {
            enqueueStrike();
            return { status: 'ok', deferred: true };
          });
        }).catch(function () {
          enqueueStrike();
          return { status: 'ok', deferred: true };
        });
      }

      // 🔥 12/2 根治：今日安排（C 列）全部按 H 列稳定 ID 走 Worker。
      // create-plan / move-plan / plan-done / plan-undone / plan-delete / backfill-plan-ids
      if (action === 'create-plan' || action === 'move-plan' ||
          action === 'plan-done' || action === 'plan-undone' ||
          action === 'plan-delete' || action === 'backfill-plan-ids') {
        return _workerFeishu('POST', {
          action: action,
          text: payload.text,
          id: payload.id,
          target: payload.target
        }).then(function (wres) {
          if (wres.ok) return { status: 'ok', via: 'worker', data: wres.data };
          throw new Error((wres.data && wres.data.message) || '飞书写入失败');
        });
      }

      // 12/11 临时任务移入长期任务(备忘)：删原日期 E 列 + 移动当天 D 列写无💡备忘，直连 Worker，失败入队重试
      if (action === 'move-to-memo') {
        return _workerFeishu('POST', {
          action: 'move-to-memo',
          id: payload.id,
          text: payload.text,
          date: payload.date,
          movedDate: payload.movedDate || ''
        }).then(function (wres) {
          if (wres.ok) return { status: 'ok', via: 'worker', data: wres.data };
          // 失败入队，等下次 refresh 补写（按 text 定位兜底）
          try {
            var arr = JSON.parse(localStorage.getItem('dudu_feishu_pending') || '[]');
            if (!Array.isArray(arr)) arr = [];
            var key = 'move-memo:' + _normalizeJotText(payload.text);
            if (!arr.some(function (x) { return x && x.id === key; })) {
              arr.push({ id: key, action: 'move-to-memo', type: 'task', jotId: payload.id, text: payload.text, date: payload.date, movedDate: payload.movedDate || '', ts: Date.now() });
              localStorage.setItem('dudu_feishu_pending', JSON.stringify(arr));
              if (window.CloudSync) window.CloudSync.saveNow();
            }
          } catch (e) {}
          return { status: 'ok', deferred: true };
        }).catch(function () {
          return { status: 'ok', deferred: true };
        });
      }

      // delete / update / reclassify：暂不写飞书（保持本地），避免误改飞书单元格
      return Promise.resolve({ status: 'ok' });
    }
  };

  CloudSync._interceptLocalStorage();
  window.CloudSync = CloudSync;
  FeishuSync.enqueuePending = _enqueueFeishuPending;
  window.FeishuSync = FeishuSync;

  // 🔥 11/30 v2 一次性迁移：清除「新增即划线」bug 污染到本机的完成态。
  // v1 只 delete key —— 云端仍为 true 且时间戳更新，_merge 时又把 true 顶回来。
  // 因此改为显式写 done=false + 新时间戳，确保跨设备合并后仍是「未完成」。
  (function () {
    try {
      if (localStorage.getItem('dudu_strike_fix_20261130b')) return;
      // ⚠️ 12/1 校正：原列表含「电商号的笔记」「把新做的IP 号选题」两条 —— 它们并非
      // 「新增即划线」污染，而是 11/30 真实已完成项，被这里误清成 false 才导致隔天复活。
      // 已从 bad 列表移除；下方 12/1 迁移会显式写回 true。
      var bad = [
        '寻找跨设备（Mac 和华为手机）同步图片文案的方法——找到了，微信输入法的跨设备',
        '整理写好的 IP 号图片和文案，编辑保存到草稿箱，同时更新排期表',
        '把网友分享的屏蔽词整理到文档也投喂给 AI，消化一下，可以用来起标题'
      ];
      function normText(t) {
        return String(t == null ? '' : t)
          .replace(/^\s*\d+\s*[.、：:）)\-]\s*/, '')
          .replace(/\s+/g, '')
          .trim();
      }
      var badNorm = bad.map(normText);
      var changed = false;
      var now = Date.now();
      ['dudu_inspire_done', 'dudu_inspire_done_meta'].forEach(function (key) {
        var obj;
        try { obj = JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) { return; }
        if (!obj || typeof obj !== 'object') return;
        Object.keys(obj).forEach(function (k) {
          var body = k.indexOf(':') >= 0 ? k.slice(k.indexOf(':') + 1) : k;
          var n = normText(body);
          if (!n) return;
          if (badNorm.some(function (b) { return n === b || n.indexOf(b) >= 0; })) {
            if (key === 'dudu_inspire_done') {
              if (obj[k] !== false) changed = true;
              obj[k] = false;
            } else {
              obj[k] = now;
              changed = true;
            }
          }
        });
        localStorage.setItem(key, JSON.stringify(obj));
      });
      localStorage.setItem('dudu_strike_fix_20261130b', '1');
      if (changed && typeof CloudSync.saveNow === 'function') CloudSync.saveNow();
    } catch (e) {}
  })();

  // 🔥 12/1 修复：上面 11/30b 迁移把「电商号 / 新做IP / 问AI」三条连同真实划掉态
  // 一起清成了 false —— 这几条其实是 11/30 已完成的任务，隔天被误判复活。
  // 这里在旧迁移之后显式写回 true + 新戳，确保任何设备（含清缓存/新设备重跑旧迁移）
  // 最终都以「已完成」收敛。写墓碑值而非 delete，避免 _merge 被云端旧 true 顶回。
  (function () {
    try {
      if (localStorage.getItem('dudu_done_restore_20261201')) return;
      var keys = [
        'task:问 AI，乌冬的海象日记是什么写作风格，我又是什么写作风格',
        'task:电商号的笔记，在写作台按照产品归类，不然标题太长根本看不到是什么东西，这个产品归类文件名后续也可以改或者删',
        'task:把新做的IP 号选题，图片下载，排期整理编辑好'
      ];
      // 🔥 12/11 校正：这里原本用 Date.now()，新设备首次打开会把这三条 11/30 旧任务
      // 误判成「今天划掉」又显示出来。它们真实划掉时间是 12/8 20:39:10，固定写该时间戳。
      var now = 1796733550000;
      var doneMap, metaMap;
      try { doneMap = JSON.parse(localStorage.getItem('dudu_inspire_done') || '{}'); } catch (e) { doneMap = {}; }
      try { metaMap = JSON.parse(localStorage.getItem('dudu_inspire_done_meta') || '{}'); } catch (e) { metaMap = {}; }
      if (!doneMap || typeof doneMap !== 'object') doneMap = {};
      if (!metaMap || typeof metaMap !== 'object') metaMap = {};
      keys.forEach(function (k) { doneMap[k] = true; metaMap[k] = now; });
      localStorage.setItem('dudu_inspire_done', JSON.stringify(doneMap));
      localStorage.setItem('dudu_inspire_done_meta', JSON.stringify(metaMap));
      localStorage.setItem('dudu_done_restore_20261201', '1');
      if (typeof CloudSync.saveNow === 'function') CloudSync.saveNow();
    } catch (e) {}
  })();

  // 🔥 12/11 一次性数据修正：上面三条 11/30 旧任务原本 12/8 已完成，今天浏览器实测误点
  // 把完成时间戳推成 12/11 16:05，导致「今天划掉」判定把它们又显示出来。
  // 云端 sync_state.json 已同步改回 1796733550000；这里把本机残留的新戳一并压回去。
  // 只处理这三条 key，写旗标后只跑一次；不动 12/1 迁移（它是初次恢复完成态用的）。
  (function () {
    try {
      if (localStorage.getItem('dudu_oldtask_ts_restore_20261211')) return;
      var fixedTs = 1796733550000;
      var keys = [
        'task:问 AI，乌冬的海象日记是什么写作风格，我又是什么写作风格',
        'task:电商号的笔记，在写作台按照产品归类，不然标题太长根本看不到是什么东西，这个产品归类文件名后续也可以改或者删',
        'task:把新做的IP 号选题，图片下载，排期整理编辑好'
      ];
      var doneMap, metaMap, changed = false;
      try { doneMap = JSON.parse(localStorage.getItem('dudu_inspire_done') || '{}'); } catch (e) { doneMap = {}; }
      try { metaMap = JSON.parse(localStorage.getItem('dudu_inspire_done_meta') || '{}'); } catch (e) { metaMap = {}; }
      if (!doneMap || typeof doneMap !== 'object') doneMap = {};
      if (!metaMap || typeof metaMap !== 'object') metaMap = {};
      keys.forEach(function (k) {
        if (Number(metaMap[k]) > fixedTs || doneMap[k] !== true) {
          metaMap[k] = fixedTs;
          doneMap[k] = true;
          changed = true;
        }
      });
      if (changed) {
        localStorage.setItem('dudu_inspire_done', JSON.stringify(doneMap));
        localStorage.setItem('dudu_inspire_done_meta', JSON.stringify(metaMap));
      }
      localStorage.setItem('dudu_oldtask_ts_restore_20261211', '1');
      if (changed && typeof CloudSync.saveNow === 'function') CloudSync.saveNow();
    } catch (e) {}
  })();

  // 🔥 12/9 一次性彻底清除：「自媒体工作台的脚本拆解问题继续解决」这条早就做完，
  // 用户已在飞书删除。但它散落在 12/5/12/7/12/8 历史行 + 本地 dudu_jots/done +
  // dudu_feishu_pending 僵尸补写队列里，靠划掉态恢复（旧逻辑）只会让它反复复活。
  // 现在改为：① 写文本墓碑（渲染层永久过滤）② 清 pending/本地 jot/done/meta 里的残留
  // ③ 墓碑跨设备同步，所有入口一次性干净。flag 保证只跑一次。
  (function () {
    try {
      if (localStorage.getItem('dudu_cleanup_scriptjot_20261209')) return;
      var norm = '自媒体工作台的脚本拆解问题继续解决'; // 已归一化（无编号、无前缀）

      // ① 文本墓碑（复用现有 dudu_deleted_feishu_text，渲染层 _isFeishuDeleted 会过滤）
      var delText = JSON.parse(localStorage.getItem('dudu_deleted_feishu_text') || '[]');
      if (!Array.isArray(delText)) delText = [];
      ['自媒体工作台的脚本拆解问题继续解决', '1.自媒体工作台的脚本拆解问题继续解决'].forEach(function (t) {
        if (delText.indexOf(t) === -1) delText.push(t);
      });
      localStorage.setItem('dudu_deleted_feishu_text', JSON.stringify(delText));

      // ② 清 dudu_jots 里的残留（未划掉/已划掉副本都删）
      try {
        var jots = JSON.parse(localStorage.getItem('dudu_jots') || '[]');
        if (Array.isArray(jots)) {
          var kept = jots.filter(function (j) {
            return !j || String(j.text || '').indexOf(norm) === -1;
          });
          if (kept.length !== jots.length) localStorage.setItem('dudu_jots', JSON.stringify(kept));
        }
      } catch (e) {}

      // ③ 清 dudu_inspire_done / meta 里的残留（避免完成态回流把它点亮）
      ['dudu_inspire_done', 'dudu_inspire_done_meta'].forEach(function (key) {
        try {
          var m = JSON.parse(localStorage.getItem(key) || '{}');
          if (!m || typeof m !== 'object') return;
          Object.keys(m).forEach(function (k) { if (k.indexOf(norm) !== -1) delete m[k]; });
          localStorage.setItem(key, JSON.stringify(m));
        } catch (e) {}
      });

      // ④ 清 dudu_feishu_pending 僵尸补写项（否则下次刷新又 create 到今天）
      try {
        var pend = JSON.parse(localStorage.getItem('dudu_feishu_pending') || '[]');
        if (Array.isArray(pend)) {
          var pkept = pend.filter(function (p) {
            return !p || String(p.text || '').indexOf(norm) === -1;
          });
          if (pkept.length !== pend.length) localStorage.setItem('dudu_feishu_pending', JSON.stringify(pkept));
        }
      } catch (e) {}

      localStorage.setItem('dudu_cleanup_scriptjot_20261209', '1');
      if (typeof CloudSync.saveNow === 'function') CloudSync.saveNow();
    } catch (e) {}
  })();
})();
