/**
 * Hublo & Google Agenda Sync
 *
 * S'appuie sur le même script Google Apps Script que la sauvegarde Drive
 * (même URL, même token) pour :
 *  - récupérer les emails Hublo analysés (attribuée / non retenue / annulée / offre)
 *    et en déduire des suggestions à valider en un clic ;
 *  - récupérer les créneaux occupés des agendas Google (alerte de conflit) ;
 *  - écrire automatiquement les missions dans l'agenda des missions.
 */

class HubloSync {
    constructor() {
        this.STATE_KEY = 'nurse_salary_hublo_state';
        this.CACHE_KEY = 'nurse_salary_agenda_cache';

        this.state = this.load(this.STATE_KEY, {});
        this.state.processed = this.state.processed || {};
        this.state.rateMap = this.state.rateMap || {};

        this.cache = this.load(this.CACHE_KEY, null);

        this.isSyncing = false;
        this.lastError = null;
        this.pushTimer = null;

        // Toute modification des missions programme une mise à jour de l'agenda
        window.addEventListener('missions-changed', () => this.schedulePush());
    }

    /* ------------------------------------------------------------------ */
    /* Persistance                                                         */
    /* ------------------------------------------------------------------ */

    load(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    saveState() {
        localStorage.setItem(this.STATE_KEY, JSON.stringify(this.state));
    }

    saveCache() {
        localStorage.setItem(this.CACHE_KEY, JSON.stringify(this.cache));
    }

    get drive() {
        return window.googleDriveSync;
    }

    isConfigured() {
        return !!(this.drive && this.drive.isConfigured());
    }

    /** Le script Google déployé gère-t-il Hublo + Agenda ? (connu après une synchro réussie) */
    serverSupportsSync() {
        return !!(this.cache && this.cache.serverSupports);
    }

    /* ------------------------------------------------------------------ */
    /* Dates                                                               */
    /* ------------------------------------------------------------------ */

    static toDateStr(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    static addDays(dateStr, days) {
        const d = new Date(dateStr + 'T00:00:00');
        d.setDate(d.getDate() + days);
        return HubloSync.toDateStr(d);
    }

    static todayStr() {
        return HubloSync.toDateStr(new Date());
    }

    /** Minutes depuis l'epoch (heure locale) pour "YYYY-MM-DD" + "HH:MM" */
    static toMinutes(dateStr, timeStr) {
        return new Date(`${dateStr}T${timeStr || '00:00'}:00`).getTime() / 60000;
    }

    /** Jours fériés français (fixes + liés à Pâques) */
    static isFrenchHoliday(dateStr) {
        const [y, m, d] = dateStr.split('-').map(Number);
        const fixed = ['01-01', '05-01', '05-08', '07-14', '08-15', '11-01', '11-11', '12-25'];
        if (fixed.includes(`${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`)) return true;

        // Calcul de Pâques (algorithme de Meeus)
        const a = y % 19, b = Math.floor(y / 100), c = y % 100;
        const dd = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
        const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - dd - g + 15) % 30;
        const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
        const mm = Math.floor((a + 11 * h + 22 * l) / 451);
        const month = Math.floor((h + l - 7 * mm + 114) / 31);
        const day = ((h + l - 7 * mm + 114) % 31) + 1;
        const easter = HubloSync.toDateStr(new Date(y, month - 1, day));
        return [1, 39, 50].some(offset => HubloSync.addDays(easter, offset) === dateStr);
    }

    static dayKind(dateStr) {
        if (HubloSync.isFrenchHoliday(dateStr)) return 'ferie';
        return new Date(dateStr + 'T00:00:00').getDay() === 0 ? 'dimanche' : 'semaine';
    }

    /* ------------------------------------------------------------------ */
    /* Synchronisation (lecture)                                           */
    /* ------------------------------------------------------------------ */

    async sync() {
        if (!this.isConfigured()) return { skipped: true };
        if (this.isSyncing) return { skipped: true };

        this.isSyncing = true;
        try {
            const today = HubloSync.todayStr();
            const from = HubloSync.addDays(today, -7);
            const to = HubloSync.addDays(today, 90);
            const url = `${this.drive.scriptUrl}?action=sync&token=${encodeURIComponent(this.drive.token)}&from=${from}&to=${to}`;

            const response = await fetch(url);
            if (!response.ok) throw new Error(`Erreur HTTP ${response.status}`);
            const result = await response.json();

            if (!result.success) throw new Error(result.error || 'Erreur de synchronisation');

            // Ancien script (sauvegarde seule) : il répond avec un backup, sans "hublo"
            if (!Array.isArray(result.hublo)) {
                throw new Error('Le script Google n\'est pas à jour : déployez la nouvelle version (voir GUIDE_GOOGLE_DRIVE.md)');
            }

            this.cache = {
                serverSupports: true,
                hublo: result.hublo,
                hubloApiOk: !!result.hubloApiOk,
                busy: result.busy || [],
                from,
                to,
                syncedAt: new Date().toISOString()
            };
            this.saveCache();
            // La connexion directe à Hublo peut échouer sans bloquer le reste (emails, agenda)
            this.lastError = result.hubloApiError ? `Connexion Hublo : ${result.hubloApiError}` : null;

            // Première synchro avec le nouveau script, ou modifications faites hors ligne
            if (!this.state.calendarInitialized || this.state.pendingPush) {
                this.pushCalendar();
            }

            return { success: true };
        } catch (error) {
            this.lastError = error.message;
            console.warn('Synchro Hublo/Agenda :', error);
            return { success: false, error: error.message };
        } finally {
            this.isSyncing = false;
        }
    }

    getLastSyncText() {
        if (!this.cache || !this.cache.syncedAt) return 'Jamais synchronisé';
        const minutes = Math.floor((Date.now() - new Date(this.cache.syncedAt).getTime()) / 60000);
        if (minutes < 1) return 'Synchronisé à l\'instant';
        if (minutes < 60) return `Synchronisé il y a ${minutes} min`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `Synchronisé il y a ${hours} h`;
        const days = Math.floor(hours / 24);
        return `Synchronisé il y a ${days} jour${days > 1 ? 's' : ''}`;
    }

    /* ------------------------------------------------------------------ */
    /* Agenda : créneaux occupés                                           */
    /* ------------------------------------------------------------------ */

    /** Événements d'agenda touchant une date donnée */
    getBusyForDate(dateStr) {
        if (!this.cache || !Array.isArray(this.cache.busy)) return [];
        const dayStart = HubloSync.toMinutes(dateStr, '00:00');
        const dayEnd = dayStart + 24 * 60;

        // Agenda des missions : écarter les événements qui sont en fait une mission de l'appli
        // (ancien import ICS pas encore repris) — même jour, même heure de début
        const missionStarts = new Set(window.dataManager.getMissions()
            .filter(m => m.status !== 'cancelled' && m.startTime)
            .map(m => `${(m.date || '').split('T')[0]}T${m.startTime}`));

        return this.cache.busy.filter(ev => {
            if (ev.missionCalendar && !ev.allDay && missionStarts.has(ev.start)) return false;
            if (ev.allDay) return ev.startDate <= dateStr && dateStr <= ev.endDate;
            const start = new Date(ev.start).getTime() / 60000;
            const end = new Date(ev.end).getTime() / 60000;
            return start < dayEnd && end > dayStart;
        });
    }

    /**
     * Disponibilité pour un créneau :
     *  free  : rien de prévu ce jour-là
     *  check : un événement ce jour-là sans chevauchement (ou journée entière)
     *  busy  : chevauchement horaire
     */
    getAvailability(dateStr, startTime, endTime) {
        const events = this.getBusyForDate(dateStr);
        if (events.length === 0) return { level: 'free', events: [] };
        if (!startTime) return { level: 'check', events };

        const start = HubloSync.toMinutes(dateStr, startTime);
        let end = endTime ? HubloSync.toMinutes(dateStr, endTime) : start + 60;
        if (end <= start) end += 24 * 60; // garde de nuit

        const overlapping = events.filter(ev => {
            if (ev.allDay) return false;
            const evStart = new Date(ev.start).getTime() / 60000;
            const evEnd = new Date(ev.end).getTime() / 60000;
            return evStart < end && evEnd > start;
        });

        if (overlapping.length > 0) return { level: 'busy', events: overlapping };
        return { level: 'check', events };
    }

    /** Texte court d'un événement d'agenda : "14:00-15:00 Dentiste (Quotidien)" */
    static describeBusy(ev) {
        if (ev.allDay) return `Journée : ${ev.title} (${ev.calendar})`;
        const hhmm = iso => iso.split('T')[1];
        return `${hhmm(ev.start)}-${hhmm(ev.end)} ${ev.title} (${ev.calendar})`;
    }

    /* ------------------------------------------------------------------ */
    /* Hublo : suggestions et offres                                       */
    /* ------------------------------------------------------------------ */

    markProcessed(msgIds, value) {
        (Array.isArray(msgIds) ? msgIds : [msgIds]).forEach(id => {
            if (id) this.state.processed[id] = value;
        });
        this.saveState();
    }

    /** Retrouve la mission concernée par un email Hublo */
    findMission(event, missions) {
        if (event.hubloId) {
            const byId = missions.find(m => m.hubloId === event.hubloId);
            if (byId) return byId;
        }
        // Une mission déjà liée à une AUTRE mission Hublo ne peut pas correspondre
        const sameDay = missions.filter(m =>
            (m.date || '').split('T')[0] === event.date &&
            !(m.hubloId && event.hubloId && m.hubloId !== event.hubloId));
        const sameStart = sameDay.find(m => m.startTime && m.startTime === event.startTime);
        if (sameStart) return sameStart;
        const active = sameDay.filter(m => m.status !== 'cancelled');
        if (active.length === 1) return active[0];
        return null;
    }

    /**
     * Construit la liste des suggestions (changements de statut) et des offres.
     * Les emails sans action nécessaire sont marqués comme traités automatiquement.
     */
    getSuggestions() {
        const result = { suggestions: [], offers: [] };
        if (!this.cache || !Array.isArray(this.cache.hublo)) return result;

        const missions = window.dataManager.getMissions();
        const today = HubloSync.todayStr();
        const events = this.cache.hublo.slice().sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
        let stateChanged = false;
        const silent = id => {
            if (!this.state.processed[id]) {
                this.state.processed[id] = 'auto';
                stateChanged = true;
            }
        };

        // --- Récapitulatifs "N nouvelles missions" (sans détail) des 3 derniers jours ---
        const digestLimit = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
        const digests = events.filter(e => e.type === 'digest' && !this.state.processed[e.msgId]);
        // Inutile si la connexion directe a fourni la liste complète des offres
        const apiOk = !!this.cache.hubloApiOk;
        digests.filter(e => apiOk || e.receivedAt < digestLimit).forEach(e => silent(e.msgId));
        const recentDigests = apiOk ? [] : digests.filter(e => e.receivedAt >= digestLimit);
        if (recentDigests.length) {
            const latest = recentDigests[recentDigests.length - 1];
            result.digest = {
                count: recentDigests.reduce((sum, e) => sum + (e.count || 1), 0),
                receivedAt: latest.receivedAt,
                url: latest.url,
                msgIds: recentDigests.map(e => e.msgId)
            };
        }

        // --- Changements de statut : ne garder que le dernier email par mission ---
        const statusEvents = events.filter(e => ['assigned', 'pending', 'declined', 'cancelled'].includes(e.type));
        const latestByKey = new Map();
        statusEvents.forEach(e => {
            const key = e.hubloId || `${e.date}|${e.startTime}`;
            const previous = latestByKey.get(key);
            if (previous) silent(previous.msgId);
            latestByKey.set(key, e);
        });

        // Créneaux sur lesquels une mission est attribuée ou une candidature en cours
        const activeSlots = new Set();
        latestByKey.forEach(e => {
            if (e.type === 'assigned' || e.type === 'pending') activeSlots.add(`${e.date}|${e.startTime}`);
        });

        latestByKey.forEach(event => {
            if (this.state.processed[event.msgId]) return;

            // Refus/annulation d'une autre mission sur un créneau où vous êtes retenu :
            // ne pas risquer d'annuler la mauvaise mission
            if ((event.type === 'declined' || event.type === 'cancelled') &&
                activeSlots.has(`${event.date}|${event.startTime}`)) {
                const linked = missions.find(m => m.hubloId && m.hubloId === event.hubloId);
                if (!linked) return silent(event.msgId);
            }

            const mission = this.findMission(event, missions);

            if (event.type === 'assigned') {
                if (!mission) {
                    if (event.date < today) return silent(event.msgId);
                    result.suggestions.push({ kind: 'add', event });
                } else if (mission.status === 'planned' || mission.status === 'cancelled') {
                    result.suggestions.push({ kind: 'confirm', event, mission });
                } else {
                    silent(event.msgId);
                }
            } else if (event.type === 'pending') {
                // Candidature envoyée sur Hublo (connexion directe uniquement)
                if (mission || event.date < today) return silent(event.msgId);
                result.suggestions.push({ kind: 'addPlanned', event });
            } else {
                // declined / cancelled
                if (mission && (mission.status === 'planned' || mission.status === 'confirmed')) {
                    result.suggestions.push({ kind: 'cancel', event, mission });
                } else {
                    silent(event.msgId);
                }
            }
        });

        // --- Offres : à venir, dédoublonnées, sans mission ni réponse Hublo sur ce créneau ---
        const answeredSlots = new Set(statusEvents.map(e => `${e.date}|${e.startTime}`));
        const offersByKey = new Map();

        events.filter(e => e.type === 'offer').forEach(e => {
            const key = e.offerKey || `${e.date}|${e.startTime}|${e.endTime}|${e.service}`;
            const group = offersByKey.get(key) || { event: e, msgIds: [] };
            group.event = e; // garder le plus récent
            group.msgIds.push(e.msgId);
            offersByKey.set(key, group);
        });

        offersByKey.forEach(group => {
            const e = group.event;
            if (group.msgIds.some(id => this.state.processed[id])) return;
            if (e.date < today) return;
            if (answeredSlots.has(`${e.date}|${e.startTime}`)) return;

            const hasMission = missions.some(m =>
                (m.date || '').split('T')[0] === e.date && m.status !== 'cancelled' &&
                this.slotsOverlap(e.date, e.startTime, e.endTime, m.startTime, m.endTime));
            if (hasMission) return;

            result.offers.push({ event: e, msgIds: group.msgIds });
        });

        result.offers.sort((a, b) => (a.event.date + a.event.startTime).localeCompare(b.event.date + b.event.startTime));
        result.suggestions.sort((a, b) => a.event.date.localeCompare(b.event.date));

        if (stateChanged) this.saveState();
        return result;
    }

    /**
     * Jours sans mission ni événement d'agenda sur les prochains jours (à partir de demain).
     */
    getFreeDays(days = 14) {
        const missions = window.dataManager.getMissions().filter(m => m.status !== 'cancelled');
        const busyMissionDays = new Set(missions.map(m => (m.date || '').split('T')[0]));
        const free = [];
        for (let i = 1; i <= days; i++) {
            const date = HubloSync.addDays(HubloSync.todayStr(), i);
            if (busyMissionDays.has(date)) continue;
            if (this.getBusyForDate(date).length) continue;
            free.push(date);
        }
        return free;
    }

    slotsOverlap(dateStr, startA, endA, startB, endB) {
        if (!startA || !startB) return true; // horaires inconnus : même jour = conflit
        const range = (s, e) => {
            const start = HubloSync.toMinutes(dateStr, s);
            let end = e ? HubloSync.toMinutes(dateStr, e) : start + 60;
            if (end <= start) end += 24 * 60;
            return [start, end];
        };
        const [a1, a2] = range(startA, endA);
        const [b1, b2] = range(startB, endB);
        return a1 < b2 && b1 < a2;
    }

    /* ------------------------------------------------------------------ */
    /* Correspondance email Hublo → type de mission (tarif)                */
    /* ------------------------------------------------------------------ */

    rateKey(event) {
        return [event.establishment, event.service, `${event.startTime}-${event.endTime}`, HubloSync.dayKind(event.date)].join('|');
    }

    rememberRate(event, rateId) {
        if (!event || !rateId) return;
        this.state.rateMap[this.rateKey(event)] = rateId;
        this.saveState();
    }

    static normalize(text) {
        return (text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    }

    /** Devine le tarif d'une mission Hublo (appris, puis horaires, puis durée) */
    guessRate(event) {
        const rates = window.dataManager.getRates();
        const learned = this.state.rateMap[this.rateKey(event)];
        if (learned && rates.some(r => r.id === learned)) return learned;

        const kind = HubloSync.dayKind(event.date);
        const start = HubloSync.toMinutes(event.date, event.startTime);
        let end = HubloSync.toMinutes(event.date, event.endTime);
        if (end <= start) end += 24 * 60;
        const duration = (end - start) / 60;
        const serviceWords = HubloSync.normalize(event.service).split(/[^a-z]+/).filter(w => w.length >= 4);

        let best = null;
        let bestScore = 0;
        rates.forEach(rate => {
            let score = 0;
            if (rate.startTime === event.startTime && rate.endTime === event.endTime) score += 10;
            else if (rate.hours > 0 && Math.abs(rate.hours - duration) < 0.01) score += 5;
            else return;

            const label = HubloSync.normalize(`${rate.acronym} ${rate.description}`);
            // "Urg C7 D", "MedPo D" ou "... dimanche"
            const isSunday = /dimanche/.test(label) || /\bd\b/.test(HubloSync.normalize(rate.acronym));
            const isHoliday = /ferie/.test(label);
            if (kind === 'ferie') score += isHoliday ? 3 : 0;
            else if (kind === 'dimanche') score += isSunday && !isHoliday ? 3 : (isHoliday ? -3 : 0);
            else score += (isSunday || isHoliday) ? -3 : 1;

            serviceWords.forEach(word => {
                if (label.includes(word.slice(0, 4))) score += 2;
            });

            if (score > bestScore) {
                bestScore = score;
                best = rate.id;
            }
        });
        return best;
    }

    /* ------------------------------------------------------------------ */
    /* Écriture dans Google Agenda                                         */
    /* ------------------------------------------------------------------ */

    schedulePush() {
        this.state.pendingPush = true;
        this.saveState();
        if (!this.isConfigured() || !this.serverSupportsSync()) return;

        clearTimeout(this.pushTimer);
        this.pushTimer = setTimeout(() => this.pushCalendar(), 3000);
    }

    buildCalendarPayload() {
        const dataManager = window.dataManager;
        const salaryManager = window.salaryManager;
        const rates = dataManager.getRates();
        const today = HubloSync.todayStr();
        const statusLabels = { planned: 'Planifiée', confirmed: 'Confirmée', completed: 'Réalisée' };
        const statusEmoji = { planned: '❓ ', confirmed: '✅ ', completed: '✔️ ' };

        return dataManager.getMissions()
            .filter(m => m.status !== 'cancelled' && (m.date || '').split('T')[0] >= today)
            .map(m => {
                const rate = rates.find(r => r.id === m.rateId) || {};
                let startTime = m.startTime || rate.startTime;
                let endTime = m.endTime || rate.endTime;
                if (!startTime && salaryManager) startTime = salaryManager.getDefaultStartTime(rate);
                if (!endTime && salaryManager) endTime = salaryManager.getDefaultEndTime(rate, startTime);

                const description = [
                    `Type: ${rate.acronym || '?'}`,
                    rate.description ? `Description: ${rate.description}` : '',
                    m.service ? `Service: ${m.service}` : '',
                    `Statut: ${statusLabels[m.status] || m.status}`,
                    m.notes ? `Notes: ${m.notes}` : '',
                    m.hubloUrl ? `Hublo: ${m.hubloUrl}` : ''
                ].filter(Boolean).join('\n');

                return {
                    id: m.id,
                    date: m.date.split('T')[0],
                    startTime: startTime || '08:00',
                    endTime: endTime || null,
                    title: `${statusEmoji[m.status] || ''}${rate.acronym || 'Mission'} - ${m.establishment || 'Non spécifié'}`,
                    description,
                    location: m.establishment || ''
                };
            });
    }

    async pushCalendar() {
        if (!this.isConfigured() || !this.serverSupportsSync()) return { skipped: true };

        const body = JSON.stringify({
            token: this.drive.token,
            action: 'calendarSync',
            missions: this.buildCalendarPayload()
        });

        try {
            let result = null;
            try {
                const response = await fetch(this.drive.scriptUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                    body
                });
                result = await response.json();
            } catch (readError) {
                // Réponse illisible (CORS) : renvoyer sans lire la réponse
                await fetch(this.drive.scriptUrl, { method: 'POST', mode: 'no-cors', body });
                result = { success: true, unread: true };
            }

            if (!result.success) throw new Error(result.error || 'Erreur agenda');

            this.state.pendingPush = false;
            this.state.calendarInitialized = true;
            this.state.lastPushAt = new Date().toISOString();
            this.saveState();
            console.log('Agenda des missions synchronisé', result);
            return result;
        } catch (error) {
            // Garder pendingPush : nouvel essai à la prochaine synchro
            console.warn('Échec de la mise à jour de l\'agenda :', error);
            this.lastError = `Agenda : ${error.message}`;
            return { success: false, error: error.message };
        }
    }
}

window.HubloSync = HubloSync;
window.hubloSync = new HubloSync();
