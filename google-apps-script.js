/**
 * Google Apps Script - Backend pour Nurse Salary Tracker
 * À déployer sur script.google.com
 *
 * Ce script fait office d'API entre l'application et :
 *  - Google Drive   : sauvegarde / restauration des données
 *  - Gmail          : lecture des emails Hublo (missions attribuées, refusées,
 *                     annulées, nouvelles offres) — aucune connexion à Hublo
 *  - Google Agenda  : créneaux occupés (alerte de conflit) et écriture
 *                     automatique des missions dans l'agenda des missions
 *
 * Routes :
 *  GET  ?token=…                                   → dernier backup (inchangé)
 *  GET  ?token=…&action=sync&from=YYYY-MM-DD&to=…  → { hublo: [...], busy: [...] }
 *  POST { token, backup }                          → nouveau backup (inchangé)
 *  POST { token, action: 'calendarSync', missions } → synchronise l'agenda missions
 */

// ============================================================================
// Configuration
// ============================================================================

const FOLDER_NAME = 'NurseSalaryTracker_Backups';
const MAX_BACKUPS = 10; // Garder les 10 derniers backups

// Agenda dans lequel les missions sont écrites automatiquement
const MISSION_CALENDAR_NAME = '🏥 Infirmier Nicos';

// Agendas dont les événements comptent comme "déjà quelque chose de prévu"
// (l'agenda des missions compte aussi, hors événements créés par l'application)
const BUSY_CALENDAR_NAMES = ['Quotidien', 'Agenda Nicos et Sarah', 'Famille', 'Sarah'];

// Nombre de jours d'emails Hublo analysés
const HUBLO_LOOKBACK_DAYS = 60;

const TIMEZONE = 'Europe/Paris';
const API_VERSION = 2;

// Clé du tag posé sur les événements d'agenda créés par l'application
const MISSION_TAG = 'nstMissionId';

// ============================================================================
// Points d'entrée HTTP
// ============================================================================

/**
 * GET - Récupérer le dernier backup, ou synchroniser Hublo + Agenda
 */
function doGet(e) {
  if (!e || !e.parameter) {
    Logger.log('doGet est appelée par l\'application, pas depuis l\'éditeur. ' +
      'Pour tester : choisissez "test" dans la liste à côté de ▶ Exécuter.');
    return;
  }
  try {
    if (!e.parameter.token || e.parameter.token !== getToken()) {
      return createResponse({ success: false, error: 'Token invalide' });
    }

    if (e.parameter.action === 'sync') {
      return createResponse(handleSync(e.parameter.from, e.parameter.to));
    }

    return createResponse(getLatestBackup());

  } catch (error) {
    return createResponse({ success: false, error: error.toString() });
  }
}

/**
 * POST - Sauvegarder un nouveau backup, ou synchroniser l'agenda des missions
 */
function doPost(e) {
  if (!e || !e.postData) {
    Logger.log('doPost est appelée par l\'application, pas depuis l\'éditeur. ' +
      'Pour tester : choisissez "test" dans la liste à côté de ▶ Exécuter.');
    return;
  }
  try {
    const data = JSON.parse(e.postData.contents);

    if (!data.token || data.token !== getToken()) {
      return createResponse({ success: false, error: 'Token invalide' });
    }

    if (data.action === 'calendarSync') {
      return createResponse(syncMissionCalendar(data.missions || []));
    }

    // Garde-fou : une requête sans backup ne doit jamais créer de fichier
    // (sinon elle pousserait un vrai backup hors des MAX_BACKUPS conservés)
    if (!data.backup || typeof data.backup !== 'object') {
      return createResponse({ success: false, error: 'Requête inconnue (backup manquant)' });
    }

    return createResponse(saveBackup(data.backup));

  } catch (error) {
    return createResponse({ success: false, error: error.toString() });
  }
}

// ============================================================================
// Sauvegarde Google Drive
// ============================================================================

function getLatestBackup() {
  const folder = getOrCreateFolder();

  // Chercher le fichier le plus récent
  const files = folder.getFilesByType('application/json');
  let latestFile = null;
  let latestDate = new Date(0);

  while (files.hasNext()) {
    const file = files.next();
    if (file.getLastUpdated() > latestDate) {
      latestDate = file.getLastUpdated();
      latestFile = file;
    }
  }

  if (!latestFile) {
    return { success: false, error: 'Aucun backup trouvé' };
  }

  const content = latestFile.getBlob().getDataAsString();

  return {
    success: true,
    data: JSON.parse(content),
    lastBackup: latestDate.toISOString(),
    fileName: latestFile.getName()
  };
}

function saveBackup(backup) {
  const folder = getOrCreateFolder();

  const now = new Date();
  const fileName = 'backup-' + Utilities.formatDate(now, TIMEZONE, 'yyyy-MM-dd-HHmm') + '.json';

  const blob = Utilities.newBlob(
    JSON.stringify(backup, null, 2),
    'application/json',
    fileName
  );

  const file = folder.createFile(blob);

  cleanOldBackups(folder);

  return {
    success: true,
    message: 'Backup sauvegardé avec succès',
    fileName: fileName,
    fileId: file.getId(),
    timestamp: now.toISOString()
  };
}

/**
 * Récupérer ou créer le dossier de backup
 */
function getOrCreateFolder() {
  const folders = DriveApp.getFoldersByName(FOLDER_NAME);

  if (folders.hasNext()) {
    return folders.next();
  } else {
    return DriveApp.createFolder(FOLDER_NAME);
  }
}

/**
 * Nettoyer les anciens backups (garder seulement les MAX_BACKUPS plus récents)
 */
function cleanOldBackups(folder) {
  const files = folder.getFilesByType('application/json');
  const fileList = [];

  while (files.hasNext()) {
    const file = files.next();
    fileList.push({ file: file, date: file.getLastUpdated() });
  }

  fileList.sort((a, b) => b.date - a.date);

  for (let i = MAX_BACKUPS; i < fileList.length; i++) {
    fileList[i].file.setTrashed(true);
  }
}

// ============================================================================
// Synchronisation Hublo (Gmail) + créneaux occupés (Agenda)
// ============================================================================

function handleSync(fromStr, toStr) {
  const today = new Date();
  const from = fromStr ? parseDay(fromStr) : addDays(today, -7);
  const to = toStr ? parseDay(toStr) : addDays(today, 90);

  // Connexion directe à Hublo (si identifiants configurés) : source la plus complète
  let hubloApi = [];
  let hubloApiError = null;
  let hubloApiEnabled = false;
  try {
    const credentials = getHubloCredentials();
    if (credentials) {
      hubloApiEnabled = true;
      hubloApi = getHubloApiEvents(credentials);
    }
  } catch (error) {
    hubloApiError = error.message || String(error);
  }

  return {
    success: true,
    version: API_VERSION,
    hublo: getHubloEvents().concat(hubloApi),
    hubloApiEnabled: hubloApiEnabled,
    hubloApiOk: hubloApiEnabled && !hubloApiError,
    hubloApiError: hubloApiError,
    busy: getBusyEvents(from, addDays(to, 1)),
    syncedAt: new Date().toISOString()
  };
}

// ============================================================================
// Connexion directe à Hublo (interface web interne, non documentée)
// ============================================================================

const HUBLO_BASE_URL = 'https://ng.hublo.com/bff-worker';
const HUBLO_SESSION_CACHE_KEY = 'hublo_session_cookie';

/**
 * Identifiants Hublo stockés dans les propriétés du script
 * (Paramètres du projet → Propriétés du script : HUBLO_PHONE, HUBLO_PASSWORD).
 * Téléphone au format international : +33612345678
 */
function getHubloCredentials() {
  const props = PropertiesService.getScriptProperties();
  const phone = props.getProperty('HUBLO_PHONE');
  const password = props.getProperty('HUBLO_PASSWORD');
  if (!phone || !password) return null;
  return { phone: normalizePhone(phone), password: password };
}

function normalizePhone(phone) {
  const digits = String(phone).replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.startsWith('0')) return '+33' + digits.slice(1);
  return '+' + digits;
}

/** Ouvre une session Hublo et renvoie l'en-tête Cookie à utiliser */
function hubloLogin(credentials) {
  const response = UrlFetchApp.fetch(HUBLO_BASE_URL + '/login', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ phone: credentials.phone, password: credentials.password }),
    headers: { 'Origin': 'https://ng.hublo.com', 'Referer': 'https://ng.hublo.com/front/fr/worker/login' },
    muteHttpExceptions: true,
    followRedirects: false
  });

  const code = response.getResponseCode();
  if (code !== 200 && code !== 201) {
    throw new Error('Connexion Hublo refusée (HTTP ' + code + ') : vérifiez HUBLO_PHONE / HUBLO_PASSWORD');
  }

  let setCookies = response.getAllHeaders()['Set-Cookie'] || [];
  if (!Array.isArray(setCookies)) setCookies = [setCookies];
  const cookie = setCookies.map(c => String(c).split(';')[0]).filter(Boolean).join('; ');
  if (!cookie) throw new Error('Connexion Hublo : session non reçue');

  CacheService.getScriptCache().put(HUBLO_SESSION_CACHE_KEY, cookie, 6 * 3600);
  return cookie;
}

/** GET authentifié ; se reconnecte une fois si la session a expiré */
function hubloGet(path, credentials) {
  const cache = CacheService.getScriptCache();
  let cookie = cache.get(HUBLO_SESSION_CACHE_KEY) || hubloLogin(credentials);

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = UrlFetchApp.fetch(HUBLO_BASE_URL + path, {
      method: 'get',
      headers: { 'Cookie': cookie, 'Origin': 'https://ng.hublo.com' },
      muteHttpExceptions: true
    });
    const code = response.getResponseCode();
    if (code === 200) return JSON.parse(response.getContentText());
    if ((code === 401 || code === 440 || code === 403) && attempt === 0) {
      cache.remove(HUBLO_SESSION_CACHE_KEY);
      cookie = hubloLogin(credentials);
      continue;
    }
    throw new Error('Hublo ' + path + ' : HTTP ' + code);
  }
}

/**
 * Lit missions attribuées, candidatures en attente, refus et offres réseau,
 * au même format que les emails analysés (le plus récent l'emporte côté appli).
 */
function getHubloApiEvents(credentials) {
  const now = new Date().toISOString();
  const events = [];
  const list = json => Array.isArray(json) ? json : (json && Array.isArray(json.result) ? json.result : []);

  const fromShift = (shift, type) => {
    const times = hubloTimes(shift.beginAt, shift.endAt);
    return {
      msgId: 'api:' + type + ':' + (shift.idInInstitution || shift.id),
      type: type,
      date: times.date,
      startTime: times.startTime,
      endTime: times.endTime,
      establishment: shift.institutionName || '',
      service: shift.serviceName || '',
      hubloId: shift.idInInstitution || ('ADL' + shift.id),
      offerKey: '',
      url: 'https://ng.hublo.com/front/fr/worker/shifts/details/' + shift.id,
      receivedAt: now,
      source: 'api'
    };
  };

  list(hubloGet('/shifts/upcoming', credentials)).forEach(s => events.push(fromShift(s, 'assigned')));
  list(hubloGet('/shifts/pending', credentials)).forEach(s => events.push(fromShift(s, 'pending')));
  list(hubloGet('/shifts/refused-by-admin', credentials)).forEach(s => events.push(fromShift(s, 'declined')));

  // Offres de vos établissements uniquement (les offres "POOL" sont ignorées)
  list(hubloGet('/offers', credentials))
    .filter(o => o.context !== 'POOL')
    .forEach(o => {
      const times = hubloTimes(o.beginAt, o.endAt);
      const remuneration = o.remuneration && o.remuneration.totalInCents
        ? o.remuneration.totalInCents / 100 : null;
      events.push({
        msgId: 'api:offer:' + (o.idOffer || o.id),
        type: 'offer',
        date: times.date,
        startTime: times.startTime,
        endTime: times.endTime,
        establishment: o.institutionName || '',
        service: o.serviceName || '',
        hubloId: '',
        offerKey: o.idOffer || String(o.id),
        url: 'https://ng.hublo.com/front/fr/worker/offers/details/' + (o.idOffer || o.id) + '/network',
        remuneration: remuneration,
        receivedAt: now,
        source: 'api'
      });
    });

  return events;
}

function hubloTimes(beginAt, endAt) {
  const begin = new Date(beginAt);
  const end = new Date(endAt);
  return {
    date: Utilities.formatDate(begin, TIMEZONE, 'yyyy-MM-dd'),
    startTime: Utilities.formatDate(begin, TIMEZONE, 'HH:mm'),
    endTime: Utilities.formatDate(end, TIMEZONE, 'HH:mm')
  };
}

/**
 * Lit les emails Hublo et renvoie les événements reconnus.
 * Les résultats d'analyse sont mis en cache 6h par message (Apps Script est lent).
 */
function getHubloEvents() {
  const query = 'from:noreply@hublo.com newer_than:' + HUBLO_LOOKBACK_DAYS + 'd -subject:Pool ' +
    '{subject:"Mission attribuée" subject:"Candidature non retenue" ' +
    'subject:"Mission annulée" subject:"nouvelle mission est disponible" ' +
    'subject:"nouvelle mission disponible" subject:"nouvelles missions sont disponibles"}';

  const threads = GmailApp.search(query, 0, 200);
  const cache = CacheService.getScriptCache();
  const events = [];

  threads.forEach(thread => {
    // Gmail regroupe les offres similaires dans un même fil : lire chaque message
    thread.getMessages().forEach(message => {
      const msgId = message.getId();
      const cacheKey = 'hublo_' + msgId;
      const cached = cache.get(cacheKey);

      let parsed;
      if (cached) {
        parsed = JSON.parse(cached);
      } else {
        parsed = parseHubloEmail(message.getSubject(), message.getPlainBody());
        cache.put(cacheKey, JSON.stringify(parsed), 21600);
      }

      if (parsed) {
        parsed.msgId = msgId;
        parsed.receivedAt = message.getDate().toISOString();
        events.push(parsed);
      }
    });
  });

  return events;
}

/**
 * Analyse un email Hublo (fonction pure, testable hors Apps Script).
 * @returns {object|null} { type, date, startTime, endTime, establishment, service, hubloId, url }
 */
function parseHubloEmail(subject, body) {
  subject = subject || '';
  body = body || '';

  // Récapitulatif "📫 N nouvelles missions sont disponibles" : aucun détail,
  // seulement le nombre d'offres et un lien vers la liste Hublo
  if (/nouvelles? missions? (sont )?disponibles? !?$/i.test(subject.trim()) && !/est disponible/i.test(subject) && !/Pool/i.test(subject)) {
    const countMatch = subject.match(/(\d+)\s+nouvelle/);
    const listUrl = body.match(/https:\/\/ng\.hublo\.com\/front\/fr\/worker\/offers(?=[?\s)])/);
    return {
      type: 'digest',
      count: countMatch ? parseInt(countMatch[1], 10) : 1,
      url: listUrl ? listUrl[0] : 'https://ng.hublo.com/front/fr/worker/offers'
    };
  }

  let type = null;
  if (/Mission attribu[ée]e/i.test(subject)) type = 'assigned';
  else if (/Candidature non retenue/i.test(subject)) type = 'declined';
  else if (/Mission annul[ée]e/i.test(subject)) type = 'cancelled';
  else if (/nouvelle mission est disponible/i.test(subject) && !/Pool/i.test(subject)) type = 'offer';
  if (!type) return null;

  const MONTHS = {
    'janvier': 1, 'fevrier': 2, 'février': 2, 'mars': 3, 'avril': 4, 'mai': 5, 'juin': 6,
    'juillet': 7, 'aout': 8, 'août': 8, 'septembre': 9, 'octobre': 10, 'novembre': 11,
    'decembre': 12, 'décembre': 12
  };

  // "vendredi 1 janvier 2027, 12:30 - 19:30" (premier créneau du corps = celui de la mission)
  const dateMatch = body.match(
    /(\d{1,2})\s+(janvier|f[ée]vrier|mars|avril|mai|juin|juillet|ao[uû]t|septembre|octobre|novembre|d[ée]cembre)\s+(\d{4}),?\s+(\d{1,2})[:h](\d{2})\s*-\s*(\d{1,2})[:h](\d{2})/i
  );
  if (!dateMatch) return null;

  const pad = n => String(n).padStart(2, '0');
  const month = MONTHS[dateMatch[2].toLowerCase()];
  const date = dateMatch[3] + '-' + pad(month) + '-' + pad(dateMatch[1]);
  const startTime = pad(dateMatch[4]) + ':' + dateMatch[5];
  const endTime = pad(dateMatch[6]) + ':' + dateMatch[7];

  const clean = s => (s || '').replace(/\s+/g, ' ').trim();

  let establishment = '';
  const estMatch = body.match(/[ÉE]tablissement\s*:\s*([^\n]+)/i);
  if (estMatch) {
    establishment = clean(estMatch[1]);
  } else {
    const seekMatch = body.match(/\n\s*([^\n]+?)\s+cherche un rempla[çc]ant/i);
    if (seekMatch) establishment = clean(seekMatch[1]);
  }

  const serviceMatch = body.match(/Service\s*:\s*([^\n]+)/i);
  const service = serviceMatch ? clean(serviceMatch[1]) : '';

  const idMatch = body.match(/ID Mission\s*:\s*(ADL\d+)/i);
  const hubloId = idMatch ? idMatch[1] : '';

  // Lien vers la mission (shifts/details) ou l'offre (offers/details).
  // Pour les refus, le corps contient aussi des offres similaires : on privilégie shifts/details.
  let url = '';
  let offerKey = '';
  const shiftUrl = body.match(/https:\/\/ng\.hublo\.com\/front\/fr\/worker\/shifts\/details\/\d+/);
  const offerUrl = body.match(/https:\/\/ng\.hublo\.com\/front\/fr\/worker\/offers\/details\/([0-9a-f]+)\/network/);
  if (type === 'offer' && offerUrl) {
    url = offerUrl[0];
    offerKey = offerUrl[1];
  } else if (shiftUrl) {
    url = shiftUrl[0];
  }

  return {
    type: type,
    date: date,
    startTime: startTime,
    endTime: endTime,
    establishment: establishment,
    service: service,
    hubloId: hubloId,
    offerKey: offerKey,
    url: url
  };
}

/**
 * Renvoie les événements des agendas "occupés" entre from (inclus) et to (exclu).
 * L'agenda des missions est inclus, sauf les événements créés par l'application
 * (tag MISSION_TAG) : un événement saisi à la main dans cet agenda compte comme occupé.
 * L'application écarte en plus ceux qui correspondent à une de ses missions (anciens imports ICS).
 */
function getBusyEvents(from, to) {
  const busy = [];

  BUSY_CALENDAR_NAMES.concat([MISSION_CALENDAR_NAME]).forEach(name => {
    const calendars = CalendarApp.getCalendarsByName(name);
    if (!calendars.length) return;
    const calendar = calendars[0];
    const isMissionCalendar = name === MISSION_CALENDAR_NAME;

    calendar.getEvents(from, to).forEach(event => {
      if (isMissionCalendar && event.getTag(MISSION_TAG)) return;

      const item = {
        title: event.getTitle() || '(sans titre)',
        calendar: name,
        allDay: event.isAllDayEvent()
      };
      if (isMissionCalendar) item.missionCalendar = true;

      if (item.allDay) {
        item.startDate = formatDay(event.getAllDayStartDate());
        // getAllDayEndDate est exclusif : on renvoie le dernier jour inclus
        item.endDate = formatDay(addDays(event.getAllDayEndDate(), -1));
      } else {
        item.start = Utilities.formatDate(event.getStartTime(), TIMEZONE, "yyyy-MM-dd'T'HH:mm");
        item.end = Utilities.formatDate(event.getEndTime(), TIMEZONE, "yyyy-MM-dd'T'HH:mm");
      }

      busy.push(item);
    });
  });

  return busy;
}

// ============================================================================
// Écriture des missions dans Google Agenda
// ============================================================================

/**
 * Réconcilie l'agenda des missions avec la liste envoyée par l'application.
 * @param {Array} missions - missions à venir non annulées :
 *   { id, date, startTime, endTime, title, description, location }
 */
function syncMissionCalendar(missions) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return { success: false, error: 'Synchronisation déjà en cours' };
  }

  try {
    const calendars = CalendarApp.getCalendarsByName(MISSION_CALENDAR_NAME);
    if (!calendars.length) {
      return { success: false, error: 'Agenda "' + MISSION_CALENDAR_NAME + '" introuvable' };
    }
    const calendar = calendars[0];

    // Fenêtre : du début de la journée jusqu'à 400 jours
    const windowStart = parseDay(formatDay(new Date()));
    const windowEnd = addDays(windowStart, 400);
    const existing = calendar.getEvents(windowStart, windowEnd);

    const tagged = {};
    const untagged = [];
    existing.forEach(event => {
      const id = event.getTag(MISSION_TAG);
      if (id) {
        tagged[id] = event;
      } else {
        untagged.push(event);
      }
    });

    const wanted = {};
    let created = 0, updated = 0, adopted = 0, deleted = 0;

    missions.forEach(mission => {
      if (!mission || !mission.id || !mission.date) return;
      wanted[mission.id] = true;

      const times = missionTimes(mission);
      let event = tagged[mission.id];

      if (!event) {
        // Adopter un événement déjà importé via ICS (même jour, même heure de début)
        const idx = untagged.findIndex(ev => !ev.isAllDayEvent() &&
          ev.getStartTime().getTime() === times.start.getTime());
        if (idx !== -1) {
          event = untagged.splice(idx, 1)[0];
          event.setTag(MISSION_TAG, mission.id);
          adopted++;
        }
      }

      if (!event) {
        event = calendar.createEvent(mission.title || 'Mission', times.start, times.end, {
          description: mission.description || '',
          location: mission.location || ''
        });
        event.setTag(MISSION_TAG, mission.id);
        created++;
        return;
      }

      let changed = false;
      if (event.getTitle() !== (mission.title || 'Mission')) {
        event.setTitle(mission.title || 'Mission');
        changed = true;
      }
      if (event.getStartTime().getTime() !== times.start.getTime() ||
          event.getEndTime().getTime() !== times.end.getTime()) {
        event.setTime(times.start, times.end);
        changed = true;
      }
      if ((event.getDescription() || '') !== (mission.description || '')) {
        event.setDescription(mission.description || '');
        changed = true;
      }
      if ((event.getLocation() || '') !== (mission.location || '')) {
        event.setLocation(mission.location || '');
        changed = true;
      }
      if (changed) updated++;
    });

    // Supprimer les missions annulées / supprimées dans l'application
    Object.keys(tagged).forEach(id => {
      if (!wanted[id]) {
        tagged[id].deleteEvent();
        deleted++;
      }
    });

    return {
      success: true,
      created: created,
      updated: updated,
      adopted: adopted,
      deleted: deleted
    };

  } finally {
    lock.releaseLock();
  }
}

/**
 * Calcule début/fin d'une mission (heure de Paris). Une fin avant le début = garde de nuit.
 */
function missionTimes(mission) {
  const startTime = mission.startTime || '08:00';
  const endTime = mission.endTime || startTime;
  const start = Utilities.parseDate(mission.date + ' ' + startTime, TIMEZONE, 'yyyy-MM-dd HH:mm');
  let end = Utilities.parseDate(mission.date + ' ' + endTime, TIMEZONE, 'yyyy-MM-dd HH:mm');
  if (end.getTime() <= start.getTime()) {
    end = new Date(end.getTime() + (mission.endTime ? 24 : 1) * 3600 * 1000);
  }
  return { start: start, end: end };
}

// ============================================================================
// Utilitaires
// ============================================================================

function parseDay(str) {
  return Utilities.parseDate(str + ' 00:00', TIMEZONE, 'yyyy-MM-dd HH:mm');
}

function formatDay(date) {
  return Utilities.formatDate(date, TIMEZONE, 'yyyy-MM-dd');
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 24 * 3600 * 1000);
}

/**
 * Créer une réponse JSON
 */
function createResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Obtenir le token de sécurité
 * IMPORTANT : remettez ici VOTRE token actuel (celui configuré dans l'application) !
 */
function getToken() {
  // Vous pouvez générer un token aléatoire sur https://www.uuidgenerator.net/
  // ou utiliser : Utilities.getUuid()
  return 'VOTRE-TOKEN-SECRET-ICI';
}

/**
 * Fonction de test : à lancer une fois depuis l'éditeur pour accorder les
 * autorisations (Drive, Gmail, Agenda) et vérifier le fonctionnement.
 */
function test() {
  Logger.log('Token actuel : ' + getToken());
  Logger.log('Dossier : ' + getOrCreateFolder().getName());

  const missionCal = CalendarApp.getCalendarsByName(MISSION_CALENDAR_NAME);
  Logger.log('Agenda missions : ' + (missionCal.length ? 'trouvé' : 'INTROUVABLE'));
  BUSY_CALENDAR_NAMES.forEach(name => {
    Logger.log('Agenda "' + name + '" : ' + (CalendarApp.getCalendarsByName(name).length ? 'trouvé' : 'INTROUVABLE'));
  });

  const credentials = getHubloCredentials();
  if (credentials) {
    try {
      const api = getHubloApiEvents(credentials);
      Logger.log('Connexion Hublo OK : ' + api.length + ' élément(s)');
      api.slice(0, 15).forEach(ev => Logger.log(JSON.stringify(ev)));
    } catch (error) {
      Logger.log('Connexion Hublo ÉCHOUÉE : ' + error.message);
    }
  } else {
    Logger.log('Connexion Hublo non configurée (propriétés HUBLO_PHONE / HUBLO_PASSWORD)');
  }

  const hublo = getHubloEvents();
  Logger.log(hublo.length + ' email(s) Hublo reconnu(s)');
  hublo.slice(0, 15).forEach(ev => Logger.log(JSON.stringify(ev)));

  const busy = getBusyEvents(new Date(), addDays(new Date(), 14));
  Logger.log(busy.length + ' événement(s) dans les 14 prochains jours');
  busy.forEach(ev => Logger.log(JSON.stringify(ev)));
}

// Export pour les tests Node (ignoré par Apps Script)
if (typeof module !== 'undefined') {
  module.exports = { parseHubloEmail: parseHubloEmail };
}
