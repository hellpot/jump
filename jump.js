// ==UserScript==
// @name         动态基准连击监控 (超出区间预警版)
// @match        https://casino.soliumbra.com/sky
// @grant        none
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/hellpot/jump/refs/heads/master/jump.js
// @downloadURL  https://raw.githubusercontent.com/hellpot/jump/refs/heads/master/jump.js
// ==/UserScript==


(function() {
    'use strict';

    const CONFIG = {
        TARGET_SELECTOR: '#main > div > div > div.console.sky-console > section.paper.chat > div.chat-log',
        CHECK_MS: 800,
        SILENT_MS: 1500,
        
        MAX_RECORDS: 10000,        
        SAMPLE_SIZE: 500,          
        MIN_SAMPLES: 20,           
        STORAGE_KEY: 'casino_raw_records_v2'
    };

    const TRACKERS = {
        tier200: {
            threshold: 200,        
            name: '<200',
            warned: false,   
            defaultInterval90: { min: 1, max: 6, density: 1.0 }
        },
        tier1000: {
            threshold: 1000,       
            name: '<1000',
            warned: false,
            defaultInterval90: { min: 1, max: 15, density: 1.0 }
        }
    };

    let watchedEl = null;
    let observer = null;
    let silentUntil = 0;
    let lastMarkerNode = null;

    let allRawRecords = []; 
    try {
        const saved = localStorage.getItem(CONFIG.STORAGE_KEY);
        if (saved) allRawRecords = JSON.parse(saved);
        if (!Array.isArray(allRawRecords)) allRawRecords = [];
    } catch (e) {
        console.warn('读取本地记录失败，将重新开始记录');
    }

    // ================= 页内悬浮 UI =================
    function createUI() {
        if (document.getElementById('casino-monitor-ui')) return;
        
        const ui = document.createElement('div');
        ui.id = 'casino-monitor-ui';
        ui.style.cssText = `
            position: fixed; top: 10px; right: 10px; z-index: 999999;
            background: rgba(0, 0, 0, 0.75); color: #00ff00; 
            font-size: 12px; font-family: monospace; 
            padding: 8px; border-radius: 6px; 
            pointer-events: none; line-height: 1.4;
            box-shadow: 0 2px 8px rgba(0,0,0,0.5);
            border: 1px solid #333;
        `;
        ui.innerHTML = `
            <div id="ui-tier200">[<200] 加载中...</div>
            <div id="ui-tier1000" style="margin-top:4px;">[<1000] 加载中...</div>
        `;
        document.body.appendChild(ui);
    }

    function updateUI(tracker, statsStr, currentStreak) {
        const el = document.getElementById(`ui-${tracker.name === '<200' ? 'tier200' : 'tier1000'}`);
        if (el) {
            el.innerText = `[${tracker.name}] ${statsStr}`;
            el.style.color = tracker.warned ? '#ff4444' : '#00ff00';
        }
    }
    // ======================================================

    // 声音引擎初始化
    let audioCtx = null;
    document.addEventListener('click', () => {
        if (!audioCtx) {
            audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            console.log('🔊 音频引擎已解锁');
        }
    }, { once: true });

    function playAlertSound() {
        if (!audioCtx) return;
        if (audioCtx.state === 'suspended') audioCtx.resume();
        const playBeep = (startTime, freq, duration) => {
            const osc = audioCtx.createOscillator();
            const gainNode = audioCtx.createGain();
            osc.type = 'square';
            osc.frequency.value = freq;
            gainNode.gain.setValueAtTime(0, startTime);
            gainNode.gain.linearRampToValueAtTime(0.2, startTime + 0.02);
            gainNode.gain.setValueAtTime(0.2, startTime + duration - 0.02);
            gainNode.gain.linearRampToValueAtTime(0, startTime + duration);
            osc.connect(gainNode);
            gainNode.connect(audioCtx.destination);
            osc.start(startTime);
            osc.stop(startTime + duration);
        };
        const now = audioCtx.currentTime;
        playBeep(now, 800, 0.15);
        playBeep(now + 0.2, 1000, 0.25);
    }

    if (Notification.permission !== 'granted') Notification.requestPermission();
    function showNotification(title, msg) {
        if (Notification.permission === 'granted') new Notification(title, { body: msg });
        playAlertSound();
        if (navigator.vibrate) navigator.vibrate([200, 100, 200]); 
    }

    // 从数据库计算当前连击数
    function getCurrentStreakFromDB(threshold) {
        let streak = 0;
        for (let i = allRawRecords.length - 1; i >= 0; i--) {
            if (allRawRecords[i] < threshold) {
                streak++;
            } else {
                break;
            }
        }
        return streak;
    }

    // 👈 修复：新增 excludeTail 参数，统计基准时排除未完成的连击
    function extractStreakLengths(records, threshold, excludeTail = false) {
        const lengths = [];
        let tempCount = 0;
        for (const val of records) {
            if (val < threshold) {
                tempCount++;
            } else {
                if (tempCount > 0) {
                    lengths.push(tempCount);
                    tempCount = 0;
                }
            }
        }
        // 如果 excludeTail 为 false，才把末尾未闭合的连击计入
        if (tempCount > 0 && !excludeTail) {
            lengths.push(tempCount);
        }
        return lengths;
    }

    function getDenseInterval90(lengths) {
        if (lengths.length === 0) return null;
        const n = lengths.length;
        const targetCount = Math.ceil(n * 0.9);
        const sorted = [...lengths].sort((a, b) => a - b);
        
        let minWidth = Infinity;
        let bestStart = -1;
        let bestEnd = -1;
        let j = 0;
        for (let i = 0; i < n; i++) {
            while (j < n && (j - i + 1) < targetCount) j++;
            if (j >= n) break;
            
            const currentMin = sorted[i];
            const currentMax = sorted[j];
            const currentWidth = currentMax - currentMin + 1; 
            
            if (currentWidth < minWidth) {
                minWidth = currentWidth;
                bestStart = currentMin;
                bestEnd = currentMax;
            } else if (currentWidth === minWidth) {
                if (currentMin < bestStart) { bestStart = currentMin; bestEnd = currentMax; }
            }
        }

        const globalMin = sorted[0];
        const globalMax = sorted[n - 1];
        const globalWidth = Math.max(1, globalMax - globalMin + 1);
        const globalDensity = n / globalWidth;
        
        let inIntervalCount = 0;
        for (const val of lengths) {
            if (val >= bestStart && val <= bestEnd) inIntervalCount++;
        }
        const intervalWidth = bestEnd - bestStart + 1;
        const intervalDensity = inIntervalCount / intervalWidth;
        const densityLift = globalDensity > 0 ? (intervalDensity / globalDensity) : 1;

        return { min: bestStart, max: bestEnd, density: densityLift };
    }

    function calculateTrackerStats(tracker) {
        const recentRecords = allRawRecords.slice(-CONFIG.SAMPLE_SIZE);
        
        // 👈 修复：传入 true，排除末尾未完成的连击，防止区间上限被当前连击拉高
        const streakLengths = extractStreakLengths(recentRecords, tracker.threshold, true);
        
        const isEnough = streakLengths.length >= CONFIG.MIN_SAMPLES;
        
        if (!isEnough) {
            return { 
                isEnough: false, 
                streakSampleCount: streakLengths.length,
                interval90: tracker.defaultInterval90
            };
        }
        
        return { 
            isEnough: true, 
            streakSampleCount: streakLengths.length,
            interval90: getDenseInterval90(streakLengths)
        };
    }

    function processNewMessage(text) {
        let val = -1;
        if (text.includes('坠机') || text.includes('机毁')) {
            val = 100;
        } else {
            const match = text.match(/安全线\s*([\d,]+)\s*米/);
            if (!match) return;
            val = parseInt(match[1].replace(/,/g, ''), 10);
            if (isNaN(val)) return;
        }

        allRawRecords.push(val);
        if (allRawRecords.length > CONFIG.MAX_RECORDS) allRawRecords.shift();
        localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(allRawRecords));

        updateTracker(TRACKERS.tier200, val);
        updateTracker(TRACKERS.tier1000, val);
    }

    function updateTracker(tracker, val) {
        const stats = calculateTrackerStats(tracker);
        
        // 预警线就是 90% 区间的上限
        const warnLimit = stats.interval90.max;

        const currentStreak = getCurrentStreakFromDB(tracker.threshold);

        if (currentStreak === 0) {
            tracker.warned = false;
        }

        // 预警条件：连击数严格大于 90% 区间上限
        if (currentStreak > warnLimit && !tracker.warned) {
            tracker.warned = true;
            const alertMsg = `连击 ${currentStreak} 次，完全超出了 90% 密集区间 (上限 ${warnLimit})`;
            console.log(`⚠️ [${tracker.name}预警] ${alertMsg}`);
            showNotification(`⚠️ ${tracker.name} 预警`, alertMsg);
        }

        let statsStr = stats.isEnough 
            ? `连击:${currentStreak} | 90%区:[${stats.interval90.min}-${stats.interval90.max}] (密度:${stats.interval90.density.toFixed(1)}x) | 预警线:>${warnLimit}` 
            : `连击:${currentStreak} | 样本不足(${stats.streakSampleCount}/${CONFIG.MIN_SAMPLES}) | 预警线:>${warnLimit}`;
        
        console.log(`📊 [${tracker.name}] ${statsStr}`);
        
        updateUI(tracker, statsStr, currentStreak);
    }

    function attach(el) {
        if (observer) observer.disconnect();
        watchedEl = el;
        silentUntil = Date.now() + CONFIG.SILENT_MS;
        lastMarkerNode = null;
        
        TRACKERS.tier200.warned = false;
        TRACKERS.tier1000.warned = false;

        updateTracker(TRACKERS.tier200, 0);
        updateTracker(TRACKERS.tier1000, 0);

        observer = new MutationObserver(() => {
            if (Date.now() < silentUntil) return;
            const markers = el.querySelectorAll('.chat-marker');
            if (markers.length === 0) return;
            const latestMarker = markers[markers.length - 1];
            if (latestMarker === lastMarkerNode) return;
            lastMarkerNode = latestMarker;
            const text = latestMarker.textContent.trim();
            if (text) processNewMessage(text);
        });

        observer.observe(el, { childList: true, subtree: true, characterData: true });
        console.log(`✅ 已挂载监听，修复后的统计逻辑已就绪...`);
    }

    createUI();

    setInterval(() => {
        const el = document.querySelector(CONFIG.TARGET_SELECTOR);
        if (el && el !== watchedEl) attach(el); 
        else if (!el && watchedEl) {
            if (observer) observer.disconnect();
            observer = null;
            watchedEl = null;
            lastMarkerNode = null;
            console.log('聊天框消失，等待重新展开');
        }
    }, CONFIG.CHECK_MS);

})();
