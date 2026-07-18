/**
 * OpenLoops Board — Renderer Logic
 *
 * Communicates with main process exclusively via window.openloops IPC bridge.
 * No node integration, no direct DB access.
 */

// ── State ──────────────────────────────────────────────────────────
let currentPreset = 'today';
let currentRange = {};
let sessions = [];
let orphans = [];
let loopStates = {};
let automatedSessions = [];
let manualSessions = [];
let showAutomated = false;
let expandedCardId = null;
let briefCache = {};
let indexerProgress = null;
let sliderDaysBack = 0;
let activeNudge = null; // { id, request }
let analyzerStatus = null; // { analyzed, pending, failed, isRunning, provider, model }

// ── Initialization ─────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    wireWindowControls();
    wireAboutModal();
    wireSettingsPanel();
    wirePresetButtons();
    wireDateSlider();
    wireAutomatedToggle();
    wireNudgeBanner();

    // Start initial data load
    loadData();

    // Listen for indexer events from main process
    if (window.openloops && window.openloops.onIndexerEvent) {
        window.openloops.onIndexerEvent((event) => {
            if (event.type === 'progress' || event.type === 'complete') {
                updateIndexerDisplay(event.progress || event);
                // Refresh data when indexer reports progress
                if (event.type === 'complete') {
                    loadData();
                }
            }
        });
    }

    // Listen for nudge events from main process
    if (window.openloops && window.openloops.onNudgeFire) {
        window.openloops.onNudgeFire((nudge) => {
            showNudgeBanner(nudge);
        });
    }

    // Periodic refresh every 30s
    setInterval(loadData, 30000);
});

// ── Window Controls ────────────────────────────────────────────────
function wireWindowControls() {
    document.getElementById('minimize-btn').addEventListener('click', () => {
        window.openloops.minimize();
    });
    document.getElementById('maximize-btn').addEventListener('click', () => {
        window.openloops.maximize();
    });
    document.getElementById('close-btn').addEventListener('click', () => {
        window.openloops.close();
    });
}

// ── About Modal ────────────────────────────────────────────────────
function wireAboutModal() {
    const overlay = document.getElementById('aboutOverlay');
    const aboutBtn = document.getElementById('about-btn');
    const closeBtn = document.getElementById('aboutCloseBtn');
    const githubLink = document.getElementById('aboutGithubLink');

    aboutBtn.addEventListener('click', () => overlay.classList.add('active'));
    closeBtn.addEventListener('click', () => overlay.classList.remove('active'));
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.classList.remove('active');
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') overlay.classList.remove('active');
    });
    githubLink.addEventListener('click', (e) => {
        e.preventDefault();
        if (window.openloops.openExternal) {
            window.openloops.openExternal('https://github.com/sanchez314c/openloops');
        }
    });
}

// ── Date Range Presets ─────────────────────────────────────────────
function wirePresetButtons() {
    const buttons = document.querySelectorAll('.preset-btn');
    buttons.forEach(btn => {
        btn.addEventListener('click', () => {
            const preset = btn.dataset.preset;
            buttons.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentPreset = preset;
            currentRange = resolvePresetLocal(preset);
            sliderDaysBack = presetToDays(preset);
            updateSliderPosition();
            loadData();
        });
    });
}

function resolvePresetLocal(preset) {
    const now = new Date();
    switch (preset) {
        case 'today': {
            const s = new Date(now); s.setHours(0,0,0,0);
            const e = new Date(now); e.setHours(23,59,59,999);
            return { from: s.toISOString(), to: e.toISOString() };
        }
        case 'week': {
            const w = new Date(now.getTime() - 7 * 86400000);
            return { from: w.toISOString(), to: now.toISOString() };
        }
        case 'month': {
            const m = new Date(now.getTime() - 30 * 86400000);
            return { from: m.toISOString(), to: now.toISOString() };
        }
        case 'all':
            return {};
        default:
            return {};
    }
}

function presetToDays(preset) {
    switch (preset) {
        case 'today': return 0;
        case 'week': return 7;
        case 'month': return 30;
        case 'all': return 365;
        default: return 0;
    }
}

// ── Date Slider ────────────────────────────────────────────────────
function wireDateSlider() {
    const slider = document.getElementById('dateSlider');
    let debounceTimer = null;

    slider.addEventListener('input', () => {
        const days = parseInt(slider.value);
        sliderDaysBack = days;
        updateSliderDateLabel(days);
        updatePresetHighlight(days);

        // Debounce the actual query
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            currentRange = daysToRange(days);
            loadData();
        }, 150);
    });
}

function daysToRange(days) {
    if (days === 0) return resolvePresetLocal('today');
    if (days >= 365) return {};
    const now = new Date();
    const from = new Date(now.getTime() - days * 86400000);
    return { from: from.toISOString(), to: now.toISOString() };
}

function updateSliderPosition() {
    const slider = document.getElementById('dateSlider');
    slider.value = sliderDaysBack;
    updateSliderDateLabel(sliderDaysBack);
}

function updateSliderDateLabel(days) {
    const display = document.getElementById('sliderDateDisplay');
    if (days === 0) {
        display.textContent = 'Today';
    } else if (days >= 365) {
        display.textContent = 'All time';
    } else {
        const d = new Date(Date.now() - days * 86400000);
        display.textContent = d.toISOString().slice(0, 10);
    }
}

function updatePresetHighlight(days) {
    const buttons = document.querySelectorAll('.preset-btn');
    buttons.forEach(b => b.classList.remove('active'));

    if (days === 0) {
        document.querySelector('[data-preset="today"]').classList.add('active');
        currentPreset = 'today';
    } else if (days === 7) {
        document.querySelector('[data-preset="week"]').classList.add('active');
        currentPreset = 'week';
    } else if (days === 30) {
        document.querySelector('[data-preset="month"]').classList.add('active');
        currentPreset = 'month';
    } else if (days >= 365) {
        document.querySelector('[data-preset="all"]').classList.add('active');
        currentPreset = 'all';
    } else {
        currentPreset = 'custom';
    }
}

// ── Automated Toggle ───────────────────────────────────────────────
function wireAutomatedToggle() {
    const btn = document.getElementById('toggleAutomated');
    btn.addEventListener('click', () => {
        showAutomated = !showAutomated;
        btn.classList.toggle('active', showAutomated);
        renderSessions();
    });
}

// ── Data Loading ───────────────────────────────────────────────────
async function loadData() {
    if (!window.openloops) {
        showFallbackState();
        return;
    }

    try {
        const range = Object.keys(currentRange).length > 0 ? currentRange : resolvePresetLocal(currentPreset);

        // Parallel queries
        const [sessionsResult, orphansResult, progressResult, classifiedResult] = await Promise.all([
            window.openloops.querySessions(range),
            window.openloops.queryOrphans(range),
            window.openloops.getIndexerProgress(),
            window.openloops.classifySessions(range),
        ]);

        sessions = sessionsResult || [];
        orphans = orphansResult || [];
        indexerProgress = progressResult;

        if (classifiedResult) {
            manualSessions = classifiedResult.manual || [];
            automatedSessions = classifiedResult.automated || [];
        } else {
            manualSessions = sessions;
            automatedSessions = [];
        }

        // Bulk fetch loop states for all sessions
        const keys = sessions.map(s => ({ tool: s.tool, sessionId: s.sessionId }));
        if (keys.length > 0) {
            try {
                const stateMap = await window.openloops.getLoopStatesBulk(keys);
                loopStates = stateMap || {};
            } catch {
                loopStates = {};
            }
        }

        renderAll();
        updateStatus('Ready');
    } catch (err) {
        console.error('Data load failed:', err);
        updateStatus('Error loading data');
    }
}

function showFallbackState() {
    updateStatus('No IPC bridge');
    document.getElementById('statSessions').textContent = '?';
    document.getElementById('statLive').textContent = '?';
    document.getElementById('statOrphans').textContent = '?';
    document.getElementById('statTools').textContent = '?';
}

// ── Rendering ──────────────────────────────────────────────────────
function renderAll() {
    renderStats();
    renderSessions();
    renderOrphans();
    renderIndexerProgress();
}

function renderStats() {
    const liveSessions = sessions.filter(s => s.live);
    const toolSet = new Set(sessions.map(s => s.tool));

    document.getElementById('statSessions').textContent = sessions.length;
    document.getElementById('statLive').textContent = liveSessions.length;

    // Use isActionableOrphan for consistent count across all surfaces
    const actionableCount = orphans.filter(isActionableOrphan).length;
    const orphanEl = document.getElementById('statOrphans');
    orphanEl.textContent = actionableCount;
    orphanEl.className = 'stat-value' + (actionableCount > 0 ? ' warning' : '');

    document.getElementById('statTools').textContent = toolSet.size;
    document.getElementById('statusItems').textContent = sessions.length + ' session' + (sessions.length !== 1 ? 's' : '');
}

function renderSessions() {
    const list = document.getElementById('liveSessionsList');
    const liveSessions = sessions.filter(s => s.live);

    // Automated toggle
    const toggleBtn = document.getElementById('toggleAutomated');
    const automatedCount = document.getElementById('automatedCount');
    const autoLive = automatedSessions.filter(s => s.live);

    if (autoLive.length > 0) {
        toggleBtn.style.display = 'inline-flex';
        automatedCount.textContent = autoLive.length;
    } else {
        toggleBtn.style.display = 'none';
    }

    document.getElementById('liveCount').textContent = liveSessions.length;

    // Filter: show manual live, plus automated if toggled
    let displaySessions;
    if (showAutomated) {
        displaySessions = liveSessions;
    } else {
        const autoIds = new Set(automatedSessions.map(s => s.tool + ':' + s.sessionId));
        displaySessions = liveSessions.filter(s => !autoIds.has(s.tool + ':' + s.sessionId));
    }

    if (displaySessions.length === 0) {
        list.innerHTML = '<div class="empty-state"><div class="empty-state-text">No live sessions</div><div class="empty-state-hint">Sessions appear here when agents are actively running</div></div>';
        return;
    }

    list.innerHTML = displaySessions.map(s => renderSessionCard(s, 'live')).join('');
    wireCardInteractions(list);
}

function renderOrphans() {
    const actionable = orphans.filter(isActionableOrphan);
    const deadPending = actionable.filter(o => o.reason === 'dead_with_pending_todos');
    const idleIncomplete = actionable.filter(o => o.reason === 'idle_with_incomplete_todos');
    const noData = actionable.filter(o => o.reason === 'no_todo_data');

    // Consistent count: only actionable orphans
    document.getElementById('orphanCount').textContent = actionable.length;

    renderOrphanGroup('deadPending', deadPending);
    renderOrphanGroup('idleIncomplete', idleIncomplete);
    renderOrphanGroup('noData', noData);

    document.getElementById('orphanEmpty').style.display = actionable.length === 0 ? 'flex' : 'none';
}

function renderOrphanGroup(prefix, items) {
    const group = document.getElementById(prefix + 'Group');
    const list = document.getElementById(prefix + 'List');
    const count = document.getElementById(prefix + 'Count');

    if (items.length === 0) {
        group.style.display = 'none';
        return;
    }

    group.style.display = 'block';
    count.textContent = '(' + items.length + ')';
    list.innerHTML = items.map(o => renderSessionCard(o.session, 'orphan', o)).join('');
    wireCardInteractions(list);
}

function renderSessionCard(session, context, orphan) {
    const key = session.tool + ':' + session.sessionId;
    const state = loopStates[key];
    const isExpanded = expandedCardId === key;
    const stateClass = state ? ' ' + state.state : '';
    const liveClass = session.live ? ' live' : '';
    const expandedClass = isExpanded ? ' expanded' : '';

    const age = formatAge(session.lastActivity);
    const todoHtml = renderTodoSummary(session);
    const actionsHtml = renderActions(session, state);
    const orphanBadge = orphan ? renderOrphanBadge(orphan.reason) : '';
    const stateBadge = state && state.state !== 'open' ? renderStateBadge(state.state) : '';
    const suggestResolve = renderSuggestResolve(session, state);

    return `
        <div class="session-card${liveClass}${stateClass}${expandedClass}" data-key="${escapeAttr(key)}" data-tool="${escapeAttr(session.tool)}" data-session-id="${escapeAttr(session.sessionId)}">
            <div class="card-header">
                <span class="tool-badge ${escapeAttr(session.tool)}">${escapeHtml(session.tool)}</span>
                <span class="project-name">${escapeHtml(session.projectSlug)}</span>
                ${session.live ? '<span class="live-dot"></span>' : ''}
                ${stateBadge}
                ${orphanBadge}
                <span class="session-age">${age}</span>
            </div>
            ${renderGoalDisplay(session)}
            ${todoHtml}
            <div class="session-meta">
                <span class="meta-item">${session.messageCount} msgs</span>
                <span class="meta-item">${escapeHtml(session.projectPath)}</span>
            </div>
            ${suggestResolve}
            ${actionsHtml}
            <div class="detail-panel" id="detail-${escapeAttr(key.replace(':', '-'))}"></div>
        </div>
    `;
}

function renderGoalDisplay(session) {
    var analysis = session.analysis;
    if (analysis && !analysis.analysisFailed && analysis.refinedGoal) {
        // Show refined goal with analyzed badge and tooltip of original seed
        var tooltip = session.goalSeed ? 'title="' + escapeAttr('Original: ' + truncate(session.goalSeed, 120)) + '"' : '';
        var verdictBadge = analysis.statusVerdict && analysis.statusVerdict !== 'open'
            ? '<span class="verdict-badge ' + escapeAttr(analysis.statusVerdict) + '">' + escapeHtml(analysis.statusVerdict.replace('_', ' ')) + '</span>'
            : '';
        return '<div class="goal-seed analyzed" ' + tooltip + '>'
            + '<span class="analyzed-badge" title="LLM-analyzed"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>analyzed</span> '
            + escapeHtml(truncate(analysis.refinedGoal, 200))
            + verdictBadge
            + '</div>';
    }
    if (session.goalSeed) {
        return '<div class="goal-seed">' + escapeHtml(truncate(session.goalSeed, 200)) + '</div>';
    }
    return '';
}

function renderTodoSummary(session) {
    if (!session.latestTodos || session.latestTodos.todos.length === 0) return '';
    const todos = session.latestTodos.todos;
    const completed = todos.filter(t => t.status === 'completed').length;
    const total = todos.length;
    const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

    return `
        <div class="todo-summary">
            <span>${completed}/${total} done</span>
            <div class="todo-progress-bar">
                <div class="todo-progress-fill" style="width: ${pct}%"></div>
            </div>
        </div>
    `;
}

function renderOrphanBadge(reason) {
    const labels = {
        'dead_with_pending_todos': 'Dead + pending',
        'idle_with_incomplete_todos': 'Idle + incomplete',
        'no_todo_data': 'No todo data',
    };
    const classes = {
        'dead_with_pending_todos': 'dead-pending',
        'idle_with_incomplete_todos': 'idle-incomplete',
        'no_todo_data': 'no-data',
    };
    return `<span class="orphan-reason ${classes[reason] || ''}">${labels[reason] || reason}</span>`;
}

function renderSuggestResolve(session, state) {
    // Show suggest-resolve only when analyzer says resolved but loop state is not yet resolved
    if (!session.analysis) return '';
    if (session.analysis.analysisFailed) return '';
    if (session.analysis.statusVerdict !== 'resolved') return '';
    if (state && state.state === 'resolved') return '';
    var key = session.tool + ':' + session.sessionId;
    var eKey = escapeAttr(key);
    return '<div class="suggest-resolve">LLM analysis suggests this loop is resolved (confidence: ' +
        Math.round((session.analysis.confidence || 0) * 100) + '%) ' +
        '<button class="action-btn resolve" data-action="resolved" data-key="' + eKey + '">Mark Resolved</button></div>';
}

function renderStateBadge(state) {
    return `<span class="loop-state-badge ${state}">${state}</span>`;
}

function renderActions(session, state) {
    const currentState = state ? state.state : 'open';
    const key = session.tool + ':' + session.sessionId;
    let buttons = '';

    const eKey = escapeAttr(key);
    if (currentState !== 'urgent') {
        buttons += `<button class="action-btn urgent" data-action="urgent" data-key="${eKey}">Mark Urgent</button>`;
    }
    if (currentState !== 'parked') {
        buttons += `<button class="action-btn park" data-action="parked" data-key="${eKey}">Park</button>`;
    }
    if (currentState !== 'snoozed') {
        buttons += `<button class="action-btn snooze" data-action="snooze-toggle" data-key="${eKey}">Snooze</button>`;
    }
    if (currentState !== 'resolved') {
        buttons += `<button class="action-btn resolve" data-action="resolved" data-key="${eKey}">Resolve</button>`;
    }
    if (currentState !== 'dismissed') {
        buttons += `<button class="action-btn dismiss" data-action="dismissed" data-key="${eKey}">Dismiss</button>`;
    }
    if (currentState !== 'open' && currentState) {
        buttons += `<button class="action-btn" data-action="open" data-key="${eKey}">Reopen</button>`;
    }

    return `
        <div class="card-actions">${buttons}</div>
        <div class="snooze-picker" id="snooze-${escapeAttr(key.replace(':', '-'))}">
            <button class="snooze-option" data-duration="30" data-key="${eKey}">30m</button>
            <button class="snooze-option" data-duration="60" data-key="${eKey}">1h</button>
            <button class="snooze-option" data-duration="240" data-key="${eKey}">4h</button>
            <button class="snooze-option" data-duration="1440" data-key="${eKey}">1d</button>
            <button class="snooze-option" data-duration="10080" data-key="${eKey}">1w</button>
        </div>
    `;
}

// ── Card Interactions ──────────────────────────────────────────────
function wireCardInteractions(container) {
    // Card click → expand/collapse
    container.querySelectorAll('.session-card').forEach(card => {
        card.addEventListener('click', (e) => {
            // Don't toggle if clicking a button
            if (e.target.closest('.action-btn, .snooze-option, .copy-brief-btn')) return;
            const key = card.dataset.key;
            toggleCard(key, card);
        });
    });

    // Action buttons
    container.querySelectorAll('.action-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const action = btn.dataset.action;
            const key = btn.dataset.key;
            // Read tool/sessionId from parent card data attributes
            const card = btn.closest('.session-card');
            const tool = card ? card.dataset.tool : undefined;
            const sessionId = card ? card.dataset.sessionId : undefined;

            if (action === 'snooze-toggle') {
                const picker = document.getElementById('snooze-' + key.replace(':', '-'));
                if (picker) picker.classList.toggle('visible');
                return;
            }

            setLoopAction(key, action, undefined, tool, sessionId);
        });
    });

    // Snooze options
    container.querySelectorAll('.snooze-option').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const key = btn.dataset.key;
            const card = btn.closest('.session-card');
            const tool = card ? card.dataset.tool : undefined;
            const sessionId = card ? card.dataset.sessionId : undefined;
            const minutes = parseInt(btn.dataset.duration);
            const until = new Date(Date.now() + minutes * 60000).toISOString();
            setLoopAction(key, 'snoozed', until, tool, sessionId);
        });
    });
}

async function toggleCard(key, cardEl) {
    if (expandedCardId === key) {
        expandedCardId = null;
        cardEl.classList.remove('expanded');
        return;
    }

    // Collapse previous
    const prev = document.querySelector('.session-card.expanded');
    if (prev) prev.classList.remove('expanded');

    expandedCardId = key;
    cardEl.classList.add('expanded');

    // Load brief
    const detailId = 'detail-' + key.replace(':', '-');
    const panel = document.getElementById(detailId);
    if (!panel) return;

    if (briefCache[key]) {
        panel.innerHTML = renderBriefPanel(briefCache[key]);
        wireBriefActions(panel);
        return;
    }

    panel.innerHTML = '<div class="skeleton skeleton-card" style="height:120px"></div>';

    try {
        // Read tool/sessionId from data attributes to avoid brittle split(':') parsing
        const tool = cardEl.dataset.tool;
        const sessionId = cardEl.dataset.sessionId;
        const brief = await window.openloops.generateBrief(tool, sessionId);
        briefCache[key] = brief;
        panel.innerHTML = renderBriefPanel(brief);
        wireBriefActions(panel);
    } catch (err) {
        panel.innerHTML = '<div class="empty-state-hint">Could not generate brief: ' + escapeHtml(String(err)) + '</div>';
    }
}

function renderBriefPanel(brief) {
    let html = '';

    // Incomplete todos
    if (brief.incompleteTodos && brief.incompleteTodos.length > 0) {
        html += '<div class="brief-section"><div class="brief-section-title">Incomplete Work</div><ul class="brief-todo-list">';
        for (const todo of brief.incompleteTodos) {
            const statusClass = todo.status === 'in_progress' ? 'in-progress' : 'pending';
            const statusLabel = todo.status === 'in_progress' ? 'WIP' : 'TODO';
            html += `<li class="brief-todo-item"><span class="todo-status ${statusClass}">[${statusLabel}]</span>${escapeHtml(todo.content)}</li>`;
        }
        html += '</ul></div>';
    }

    // Completed todos
    if (brief.completedTodos && brief.completedTodos.length > 0) {
        html += '<div class="brief-section"><div class="brief-section-title">Completed</div><ul class="brief-todo-list">';
        for (const todo of brief.completedTodos) {
            html += `<li class="brief-todo-item"><span class="todo-status completed">[DONE]</span>${escapeHtml(todo.content)}</li>`;
        }
        html += '</ul></div>';
    }

    // Resume commands
    if (brief.resumeCommands && brief.resumeCommands.length > 0) {
        html += '<div class="brief-section"><div class="brief-section-title">Resume Commands</div><div class="resume-commands">';
        for (const cmd of brief.resumeCommands) {
            html += `<span class="cmd-line"><span class="cmd-comment"># ${escapeHtml(cmd.tool)}</span></span>`;
            html += `<span class="cmd-line">cd ${escapeHtml(cmd.workingDir)} && ${escapeHtml(cmd.command)}</span>`;
            if (cmd.note) {
                html += `<span class="cmd-line"><span class="cmd-comment"># ${escapeHtml(cmd.note)}</span></span>`;
            }
        }
        html += '</div></div>';
    }

    // Next steps (from analysis)
    if (brief.nextSteps && brief.nextSteps.length > 0) {
        html += '<div class="brief-section"><div class="brief-section-title">Next Steps</div><ol class="next-steps-list">';
        for (var i = 0; i < brief.nextSteps.length; i++) {
            html += '<li class="next-step-item">' + escapeHtml(brief.nextSteps[i]) + '</li>';
        }
        html += '</ol></div>';
    }

    // Tangent summary (from analysis)
    if (brief.tangentSummary) {
        html += '<div class="brief-section"><div class="brief-section-title">Tangent/Drift</div><div class="tangent-summary">' + escapeHtml(brief.tangentSummary) + '</div></div>';
    }

    // Session info
    html += `<div class="brief-section">
        <div class="brief-section-title">Session Info</div>
        <div class="session-meta" style="flex-direction:column;align-items:flex-start;gap:4px">
            <span class="meta-item">Last active: ${brief.lastActivity} (${brief.idleTime} ago)</span>
            <span class="meta-item">Messages: ${brief.messageCount}</span>
            <span class="meta-item">Project: ${escapeHtml(brief.projectPath)}</span>
        </div>
    </div>`;

    // Copy button
    html += `<button class="copy-brief-btn" data-brief-key="${escapeAttr(brief.tool + ':' + brief.sessionId)}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        Copy Brief
    </button>`;

    return html;
}

function wireBriefActions(panel) {
    panel.querySelectorAll('.copy-brief-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const key = btn.dataset.briefKey;
            const brief = briefCache[key];
            if (brief && brief.briefText) {
                try {
                    await navigator.clipboard.writeText(brief.briefText);
                    btn.classList.add('copied');
                    btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg> Copied';
                    setTimeout(() => {
                        btn.classList.remove('copied');
                        btn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy Brief';
                    }, 2000);
                } catch {
                    // Fallback for environments without clipboard API
                    btn.textContent = 'Copy failed';
                }
            }
        });
    });
}

// ── Loop State Actions ─────────────────────────────────────────────
async function setLoopAction(key, state, snoozeUntil, tool, sessionId) {
    // If tool/sessionId not passed, extract from the key (backward compat)
    if (!tool || !sessionId) {
        const idx = key.indexOf(':');
        tool = key.slice(0, idx);
        sessionId = key.slice(idx + 1);
    }
    try {
        await window.openloops.setLoopState(tool, sessionId, state, snoozeUntil || undefined);
        loopStates[key] = { tool, sessionId, state, updatedAt: new Date().toISOString(), snoozeUntil: snoozeUntil || null, notes: null };
        // Clear brief cache for this session (state changed)
        delete briefCache[key];
        renderAll();
    } catch (err) {
        console.error('Failed to set loop state:', err);
    }
}

// ── Indexer Progress ───────────────────────────────────────────────
function renderIndexerProgress() {
    const el = document.getElementById('indexerProgress');
    const indicator = document.getElementById('statusIndicator');

    if (!indexerProgress) {
        el.innerHTML = '<span>Waiting for indexer...</span>';
        return;
    }

    if (indexerProgress.isRunning) {
        indicator.className = 'status-indicator indexing';
        el.innerHTML = `Indexing <span class="progress-date">${indexerProgress.indexedFiles}/${indexerProgress.totalFiles}</span>`;
        if (indexerProgress.indexedBackTo) {
            el.innerHTML += ` back to <span class="progress-date">${indexerProgress.indexedBackTo}</span>`;
        }
    } else {
        indicator.className = 'status-indicator';
        if (indexerProgress.indexedBackTo) {
            el.innerHTML = `Indexed to <span class="progress-date">${indexerProgress.indexedBackTo}</span>`;
        } else {
            el.innerHTML = '<span>Index ready</span>';
        }
    }
}

function updateIndexerDisplay(progress) {
    indexerProgress = progress;
    renderIndexerProgress();
}

// ── Status Bar ─────────────────────────────────────────────────────
function updateStatus(text) {
    document.getElementById('statusText').textContent = text;
}

// ── Utility ────────────────────────────────────────────────────────
function formatAge(isoDate) {
    const ms = Date.now() - new Date(isoDate).getTime();
    const minutes = ms / 60000;
    if (minutes < 1) return 'just now';
    if (minutes < 60) return Math.round(minutes) + 'm ago';
    const hours = minutes / 60;
    if (hours < 24) return hours.toFixed(1) + 'h ago';
    const days = hours / 24;
    return days.toFixed(1) + 'd ago';
}

function formatDuration(totalMin) {
    var m = Math.max(0, Math.round(totalMin));
    if (m < 60) return m + 'm';
    var h = m / 60;
    if (h < 24) return h.toFixed(1) + 'h';
    return (h / 24).toFixed(1) + 'd';
}

function truncate(str, maxLen) {
    if (!str) return '';
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen) + '...';
}

function escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

/** Escape a string for safe insertion into HTML attribute values (double-quoted). */
function escapeAttr(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"'`=/]/g, c =>
        ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;','`':'&#96;','=':'&#61;','/':'&#47;'}[c]));
}

// ── Nudge Banner ──────────────────────────────────────────────
function wireNudgeBanner() {
    const parkBtn = document.getElementById('nudgeParkBtn');
    const switchBtn = document.getElementById('nudgeSwitchBtn');
    const snoozeBtn = document.getElementById('nudgeSnoozeBtn');
    const dismissBtn = document.getElementById('nudgeDismissBtn');

    parkBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        respondToNudge('park');
    });

    switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        respondToNudge('switch');
    });

    snoozeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const picker = document.getElementById('nudgeSnoozePicker');
        picker.style.display = picker.style.display === 'none' ? 'flex' : 'none';
    });

    dismissBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        respondToNudge('dismissed');
    });

    // Snooze duration options
    document.querySelectorAll('.nudge-snooze-option').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const minutes = parseInt(btn.dataset.minutes);
            respondToNudge('snooze', minutes);
        });
    });
}

function showNudgeBanner(nudge) {
    activeNudge = nudge;
    var banner = document.getElementById('nudgeBanner');
    var title = document.getElementById('nudgeBannerTitle');
    var desc = document.getElementById('nudgeBannerDesc');
    var snoozePicker = document.getElementById('nudgeSnoozePicker');

    var loop = nudge.request.urgentLoop;
    var urgentLabel = loop.goalSeed
        ? loop.projectSlug + ' (' + truncate(loop.goalSeed, 40) + ')'
        : loop.projectSlug;
    var activeLabel = nudge.request.activeSession
        ? (nudge.request.activeSession.goalSeed
            ? nudge.request.activeSession.projectSlug + ' (' + truncate(nudge.request.activeSession.goalSeed, 40) + ')'
            : nudge.request.activeSession.projectSlug)
        : null;

    title.textContent = 'Drift Nudge: ' + urgentLabel;
    desc.textContent = loop.projectSlug + ' has been idle for ' +
        formatDuration(loop.idleMinutes) +
        (activeLabel ? ' while you work on ' + activeLabel : '');

    snoozePicker.style.display = 'none';
    banner.style.display = 'block';
    // Enable all action buttons
    enableNudgeButtons(true);
}

function enableNudgeButtons(enabled) {
    var btns = document.querySelectorAll('.nudge-action-btn');
    btns.forEach(function(btn) { btn.disabled = !enabled; });
}

function hideNudgeBanner() {
    const banner = document.getElementById('nudgeBanner');
    banner.style.display = 'none';
    activeNudge = null;
}

async function respondToNudge(decision, snoozeDurationMinutes) {
    if (!activeNudge || !window.openloops) return;
    enableNudgeButtons(false);

    try {
        await window.openloops.respondToNudge(activeNudge.id, decision, snoozeDurationMinutes);
        hideNudgeBanner();
        loadData();
    } catch (err) {
        console.error('Failed to respond to nudge:', err);
        enableNudgeButtons(true);
    }
}

// ── Settings Panel ────────────────────────────────────────────────
function wireSettingsPanel() {
    var overlay = document.getElementById('settingsOverlay');
    var settingsBtn = document.getElementById('settings-btn');
    var closeBtn = document.getElementById('settingsCloseBtn');
    var runBtn = document.getElementById('settingsRunAnalyzer');
    var routingSelect = document.getElementById('settingsRoutingPolicy');
    var cloudToggle = document.getElementById('settingsCloudToggle');

    settingsBtn.addEventListener('click', function() {
        overlay.classList.add('active');
        loadSettingsData();
    });
    closeBtn.addEventListener('click', function() { overlay.classList.remove('active'); });
    overlay.addEventListener('click', function(e) {
        if (e.target === overlay) overlay.classList.remove('active');
    });
    document.addEventListener('keydown', function(e) {
        if (e.key === 'Escape' && overlay.classList.contains('active')) {
            overlay.classList.remove('active');
        }
    });

    runBtn.addEventListener('click', function() {
        runBtn.disabled = true;
        runBtn.textContent = 'Running...';
        if (window.openloops && window.openloops.runAnalyzer) {
            window.openloops.runAnalyzer(10).then(function(count) {
                runBtn.textContent = 'Analyzed ' + count + ' sessions';
                loadSettingsData();
                loadData(); // Refresh board
                setTimeout(function() { runBtn.disabled = false; runBtn.textContent = 'Run Analyzer Now'; }, 3000);
            }).catch(function(err) {
                runBtn.textContent = 'Error: ' + String(err).slice(0, 40);
                setTimeout(function() { runBtn.disabled = false; runBtn.textContent = 'Run Analyzer Now'; }, 3000);
            });
        }
    });

    routingSelect.addEventListener('change', function() {
        if (window.openloops && window.openloops.setAnalyzerConfig) {
            window.openloops.setAnalyzerConfig({ routingPolicy: routingSelect.value });
        }
    });

    cloudToggle.addEventListener('click', function() {
        cloudToggle.classList.toggle('on');
        if (window.openloops && window.openloops.setAnalyzerConfig) {
            window.openloops.setAnalyzerConfig({
                cloud: { enabled: cloudToggle.classList.contains('on') }
            });
        }
    });
}

async function loadSettingsData() {
    if (!window.openloops) return;

    try {
        // Detect local runtime
        if (window.openloops.detectLocalRuntime) {
            var runtime = await window.openloops.detectLocalRuntime();
            var statusEl = document.getElementById('settingsLocalStatus');
            var modelPicker = document.getElementById('settingsModelPicker');

            if (runtime.available) {
                statusEl.textContent = 'Running';
                statusEl.className = 'settings-value available';
                // Populate model picker
                modelPicker.innerHTML = '<option value="">Auto-detect</option>';
                for (var i = 0; i < runtime.models.length; i++) {
                    var opt = document.createElement('option');
                    opt.value = runtime.models[i];
                    opt.textContent = runtime.models[i];
                    modelPicker.appendChild(opt);
                }
            } else {
                statusEl.textContent = 'Not detected';
                statusEl.className = 'settings-value offline';
            }
        }

        // Load analyzer config
        if (window.openloops.getAnalyzerConfig) {
            var config = await window.openloops.getAnalyzerConfig();
            document.getElementById('settingsRoutingPolicy').value = config.routingPolicy || 'none';
            var cloudToggle = document.getElementById('settingsCloudToggle');
            if (config.cloud && config.cloud.enabled) {
                cloudToggle.classList.add('on');
            } else {
                cloudToggle.classList.remove('on');
            }
            if (config.cloud && config.cloud.provider) {
                document.getElementById('settingsCloudProvider').value = config.cloud.provider;
            }
            if (config.cloud && config.cloud.model) {
                document.getElementById('settingsCloudModel').value = config.cloud.model;
            }
            if (config.local && config.local.model) {
                document.getElementById('settingsModelPicker').value = config.local.model;
            }
        }

        // Load queue status
        if (window.openloops.getAnalyzerStatus) {
            analyzerStatus = await window.openloops.getAnalyzerStatus();
            document.getElementById('queueAnalyzed').textContent = analyzerStatus.analyzed || 0;
            document.getElementById('queuePending').textContent = analyzerStatus.pending || 0;
            document.getElementById('queueFailed').textContent = analyzerStatus.failed || 0;
        }
    } catch (err) {
        console.error('Failed to load settings:', err);
    }
}

/**
 * Predicate: is this orphan actionable?
 * An orphan is NOT actionable if its state is resolved, dismissed,
 * actively snoozed (state === 'snoozed' and snooze_until is in the future),
 * or parked.
 */
function isActionableOrphan(orphan) {
    const key = orphan.session.tool + ':' + orphan.session.sessionId;
    const state = loopStates[key];
    if (!state) return true;
    if (state.state === 'resolved' || state.state === 'dismissed') return false;
    if (state.state === 'snoozed') {
        // Active snooze: hide while snooze is in the future
        if (state.snoozeUntil && new Date(state.snoozeUntil).getTime() > Date.now()) return false;
        // Expired snooze: treat as open (actionable)
    }
    if (state.state === 'parked') return false;
    return true;
}
