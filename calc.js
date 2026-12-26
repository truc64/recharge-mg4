// Calculs purs : aucune carte, aucun réseau. Testés par tests/test.js.
(function (g) {
  const PERTES = 1.10;          // kWh payés = kWh dans la batterie + 10 %
  const KW_MAX_RAPIDE = 87;     // à la borne
  const KW_MAX_LENTE = 11;
  const KW_BATT_10_80 = 79;     // 10 à 80 % en 28 min
  const KW_BATT_80_100 = 23.4;  // 80 à 100 % en 27 min

  // Bilan du trajet. s = {batt, conso, reserve, cap}
  function bilan(km, s) {
    const energie = km * s.conso / 100;
    const dispo = (s.batt - s.reserve) * s.cap / 100;
    return {
      energie, dispo,
      manque: Math.max(0, energie - dispo),
      cible: s.reserve + energie / s.cap * 100,       // % qu'il faudrait au départ
      arrivee: s.batt - energie / s.cap * 100         // % à destination sans charger
    };
  }

  // Durée estimée en minutes, de a % à b %
  function duree(a, b, kw, cap, dc) {
    const lente = kw < 50 && !dc;
    const p = Math.min(kw, lente ? KW_MAX_LENTE : KW_MAX_RAPIDE) / PERTES;
    const p1 = Math.min(p, KW_BATT_10_80), p2 = Math.min(p, KW_BATT_80_100);
    const bas = Math.max(0, Math.min(b, 80) - a);
    const haut = Math.max(0, b - Math.max(a, 80));
    return (bas * cap / 100 / p1 + haut * cap / 100 / p2) * 60;
  }

  // Un arrêt à une borne. km1 = jusqu'à la borne, km2 = ensuite.
  // premier = true : premier arrêt d'une série, on charge à 80 %.
  function arret(km1, km2, st, s, premier) {
    const arr = s.batt - km1 * s.conso / s.cap;
    const besoin = s.reserve + km2 * s.conso / s.cap;
    const cible = premier ? 80 : Math.max(besoin, arr);
    const ajout = Math.max(0, cible - arr) * s.cap / 100;
    const paye = ajout * PERTES;
    return {
      arr, cible, ajout, paye, besoin,
      ok: arr >= s.reserve && cible <= 100 && cible > arr,
      cout: st.prix == null ? null : paye * st.prix,
      min: duree(arr, cible, st.kw, s.cap, st.dc)
    };
  }

  function dist(a, b) { // km à vol d'oiseau, points [lat, lon]
    const r = Math.PI / 180, la = (a[0] + b[0]) / 2 * r;
    const x = (b[1] - a[1]) * r * Math.cos(la), y = (b[0] - a[0]) * r;
    return Math.sqrt(x * x + y * y) * 6371;
  }

  // Km cumulés le long du tracé
  function cumul(pts) {
    const c = [0];
    for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + dist(pts[i - 1], pts[i]));
    return c;
  }

  // Projette un point sur le tracé : {ecart, km} (km parcourus à cet endroit)
  function projette(p, pts, cum) {
    const kx = Math.cos(p[0] * Math.PI / 180) * 111.19, ky = 111.19;
    let best = Infinity, km = 0;
    for (let i = 1; i < pts.length; i++) {
      const ax = (pts[i - 1][1] - p[1]) * kx, ay = (pts[i - 1][0] - p[0]) * ky;
      const dx = (pts[i][1] - pts[i - 1][1]) * kx, dy = (pts[i][0] - pts[i - 1][0]) * ky;
      const l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) { best = d; km = cum[i - 1] + t * (cum[i] - cum[i - 1]); }
    }
    return { ecart: best, km };
  }

  // Trie par coût. Les prix avec frais en plus passent après (coût réel plus haut), les inconnus à la fin.
  const rang = c => c.st.prix == null ? 2 : c.st.frais ? 1 : 0;
  function parCout(a, b) {
    return rang(a) - rang(b) || (a.cout || 0) - (b.cout || 0) || (a.detour || 0) - (b.detour || 0);
  }

  // Premier arrêt : on n'ajoute pas les mêmes kWh partout, donc on compare le prix au kWh
  function parPrix(a, b) {
    return rang(a) - rang(b) || (a.st.prix || 0) - (b.st.prix || 0) || (a.detour || 0) - (b.detour || 0);
  }

  // Choisit environ n bornes à vol d'oiseau autour du tracé.
  // Renvoie {premier, liste} ; premier = true s'il faut plusieurs arrêts (ou si « plusieurs » l'impose).
  function preselection(stations, pts, km, s, n, plusieurs) {
    const cum = cumul(pts), k = km / (cum[cum.length - 1] || 1);
    const la = pts.map(p => p[0]), lo = pts.map(p => p[1]), m = 0.08;
    const box = [Math.min(...la) - m, Math.max(...la) + m, Math.min(...lo) - m * 1.4, Math.max(...lo) + m * 1.4];
    const proches = [];
    for (const st of stations) {
      if (!st.kw) continue; // puissance non déclarée : durée impossible à calculer
      if (st.lat < box[0] || st.lat > box[1] || st.lon < box[2] || st.lon > box[3]) continue;
      const p = projette([st.lat, st.lon], pts, cum);
      if (p.ecart > 6) continue;
      const km1 = p.km * k + p.ecart * 1.3, km2 = km - p.km * k + p.ecart * 1.3;
      proches.push({ st, km1, km2, detour: p.ecart * 2.6 });
    }
    const essai = premier => proches
      .map(c => Object.assign({}, c, arret(c.km1, c.km2, c.st, s, premier)))
      .filter(c => c.ok);
    let liste = plusieurs ? [] : essai(false), premier = false;
    if (!liste.length) {
      premier = true;
      liste = essai(true);
      // premier arrêt : on veut avancer, donc la 2e moitié de ce qui est atteignable
      const loin = Math.max(0, ...liste.map(c => c.km1));
      liste = liste.filter(c => c.km1 >= loin * 0.5);
      liste.forEach(c => { c.apres = nbArrets(c.km2, Object.assign({}, s, { batt: 80 })); });
      const mini = Math.min(...liste.map(c => c.apres));
      liste = liste.filter(c => c.apres === mini);
    }
    liste.sort(premier ? parPrix : parCout);
    // pas deux bornes collées avec le même prix, et on garde de la variété
    const choix = [];
    for (const c of liste) {
      if (choix.length >= n) break;
      if (choix.some(x => x.st.prix === c.st.prix && dist([x.st.lat, x.st.lon], [c.st.lat, c.st.lon]) < 0.5)) continue;
      choix.push(c);
    }
    return { premier, liste: choix };
  }

  // Nombre d'arrêts estimé (au mieux : charge à 80 % entre deux)
  function nbArrets(km, s) {
    let reste = km - (s.batt - s.reserve) * s.cap / s.conso;
    if (reste <= 0) return 0;
    const dernier = (100 - s.reserve) * s.cap / s.conso, milieu = (80 - s.reserve) * s.cap / s.conso;
    let n = 1;
    while (reste > dernier && n < 10) { n++; reste -= milieu; }
    return n;
  }

  // ---- Prix ----
  function net(t) {
    return (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }
  // Lit un prix au kWh dans le texte déclaré. Renvoie {prix, frais} ou null.
  function lirePrix(txt) {
    let t = net(txt).replace(/,/g, '.').replace(/\u0080/g, '€').replace(/\([^)]*\bht\b[^)]*\)/g, '');
    if (!t || /\d\s*€?\s*ht\b|\bht\b|kwhht|hors taxe/.test(t)) return null; // HT : on ne devine pas la TVA
    // Export automatique « 0.4667€ par kwh de charge » : montants hors taxes qui ne le disent pas
    if (/par kwh de charge/.test(t) || /\d\.\d{4}/.test(t)) return null;
    let v = null, m;
    if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:€|euros?|eur|e)\s*(?:ttc)?\s*(?:\/|par|le|du)?\s*kwh/))) v = +m[1];
    else if ((m = t.match(/(\d+(?:\.\d+)?)\s*(?:cts?|centimes?|c€|c)\s*(?:€)?\s*(?:ttc)?\s*(?:\/|par|le|du)?\s*kwh/))) v = +m[1] / 100;
    else if (/^\s*0?\.\d+\s*€?\s*$/.test(t)) v = parseFloat(t);
    if (v == null || v < 0.1 || v > 1.5) return null;
    return { prix: Math.round(v * 1000) / 1000, frais: /minute|\d*min\b|\/\s*mn|heure|session|connexion|cout fixe|par charge|forfait/.test(t) };
  }

  // Noms à chercher quand ils diffèrent du nom de série Kargit
  const ALIAS = {
    'easy-charge-services': ['easycharge'], 'tesla-supercharger': ['tesla'], 'engie-vianeo': ['vianeo'],
    'plug-inn-fast-charge': ['pluginn'], 'shell-recharge': ['shell'], 'oscea-64': ['oscea'],
    'avia-volt': ['aviavolt'], 'leclerc': ['eleclerc', 'leclerc'], 'te80': [], 'r3': [], 'regard': [],
    'aqui': [], 'eborn': []
  };
  const EXACT = { 'aqui': 'aqui', 'r3': 'r3', 'eborn': 'eborn' }; // noms courts : égalité stricte
  function reseau(noms, series) {
    // L'enseigne d'abord (plus précise), puis l'opérateur
    for (const n of noms) {
      const x = net(n).replace(/[^a-z0-9]/g, '');
      for (const cle of series) {
        if (EXACT[cle] ? x === EXACT[cle] : (ALIAS[cle] || [cle.replace(/-/g, '')]).some(a => x.includes(a))) return cle;
      }
    }
    return null;
  }

  // Un code interne (« LFR3743EVCP06 ») ne dit rien : on met le réseau et la commune
  function nomLisible(s) {
    let n = s.nom.trim().replace(/^\[[A-Z]+\]\s*/, '');
    if (/^[A-Z0-9*_-]{8,}$/.test(n) && /\d/.test(n)) {
      const m = s.adr.match(/\d{4,5}[ ,]+([^,\d]+)/);
      n = s.op + (m ? ' ' + m[1].trim() : '');
    }
    return n.slice(0, 60);
  }

  // « Mo-Fr 08:00-19:00 » devient « lun-ven 08:00-19:00 »
  const JOURS = { Mo: 'lun', Tu: 'mar', We: 'mer', Th: 'jeu', Fr: 'ven', Sa: 'sam', Su: 'dim', PH: 'fériés' };
  const horaires = h => h.replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su|PH)[neduit]?\b/g, (m, j) => JOURS[j]).replace(/,(?=\S)/g, ', ');

  // Regroupe les prises en stations. prixReseau = {cle: {prix, mois}}
  function regroupe(rows, prixReseau, auj) {
    const limite = new Date(auj.getTime() - 365 * 864e5).toISOString().slice(0, 10);
    const par = new Map(), series = Object.keys(prixReseau).sort((a, b) => b.length - a.length);
    for (const r of rows) {
      const kw = +r.puissance_nominale || 0, lat = r.consolidated_latitude, lon = r.consolidated_longitude;
      if (!lat || !lon || r.station_deux_roues === true) continue;
      const lente = kw < 50, reserve = net(r.condition_acces).includes('reserve');
      if (lente && reserve && r.paiement_cb !== true) continue;
      if (!lente && r.prise_type_combo_ccs === false && r.prise_type_chademo === true) continue; // CHAdeMO : incompatible MG4
      if (lente && r.prise_type_2 === false && r.prise_type_combo_ccs !== true) continue; // prise incompatible
      // certains identifiants (« Non concerné ») sont communs à toute la France : on ajoute l'endroit
      const id = (r.id_station_itinerance || '') + '@' + lat.toFixed(2) + ',' + lon.toFixed(2);
      let s = par.get(id);
      if (!s) par.set(id, s = { id, lat, lon, kw: 0, n: 0, nr: 0, noms: [r.nom_enseigne, r.nom_operateur],
        nom: r.nom_station || r.nom_enseigne || 'Borne', op: r.nom_enseigne || r.nom_operateur || '', adr: r.adresse_station || '',
        h: (r.horaires || '').trim(), ccs: false, decl: null });
      s.n++; if (!lente) s.nr++;
      if (!lente && r.prise_type_combo_ccs === true) s.ccs = true;
      if (r.paiement_cb === true) s.cb = true;
      const recent = (r.date_maj || '') >= limite;
      const p = !recent ? null : r.gratuit === true ? { prix: 0, frais: false } : lirePrix(r.tarification);
      if (p && (!s.decl || kw > s.decl.kw)) s.decl = { ...p, date: r.date_maj, kw };
      if (kw > s.kw) { s.kw = kw; s.dc = !lente || (r.prise_type_combo_ccs === true && r.prise_type_2 !== true); }
    }
    const out = [], vus = new Map();
    for (const s of par.values()) {
      let prix = null, src = 'prix inconnu', frais = false;
      // le prix d'une prise lente ne vaut pas pour les rapides de la même station
      if (s.decl && (s.kw < 50 || s.decl.kw >= 50)) { prix = s.decl.prix; src = 'prix déclaré le ' + s.decl.date.split('-').reverse().join('/'); frais = s.decl.frais; }
      else if (s.kw >= 50) {
        const c = reseau(s.noms, series);
        if (c) { prix = prixReseau[c].prix; src = 'prix médian du réseau, ' + prixReseau[c].mois; }
      }
      const o = { id: s.id, lat: +s.lat.toFixed(5), lon: +s.lon.toFixed(5), kw: Math.round(s.kw), dc: !!s.dc, n: s.kw >= 50 ? s.nr : s.n,
        nom: nomLisible(s), op: s.op.slice(0, 40), adr: s.adr.slice(0, 80), prix, src, frais };
      if (s.cb) o.cb = true;
      if (s.h && !/^(24\/7|Mo-Su 00:00-23:5\d)$/.test(s.h)) o.h = horaires(s.h).slice(0, 110);
      if (s.kw >= 50 && !s.ccs) o.doute = true; // connecteur non déclaré
      // même réseau déclaré deux fois au même endroit : une seule station
      const cle = net(s.noms[1] || s.noms[0]).slice(0, 6) + (s.kw >= 50);
      const voisins = vus.get(cle) || []; vus.set(cle, voisins);
      const double = voisins.find(v => Math.abs(v.lat - o.lat) < 0.0007 && Math.abs(v.lon - o.lon) < 0.001);
      if (double) {
        double.cb = double.cb || o.cb;
        double.n = Math.max(double.n, o.n); double.kw = Math.max(double.kw, o.kw);
        if (double.prix == null) { double.prix = o.prix; double.src = o.src; double.frais = o.frais; }
        continue;
      }
      voisins.push(o); out.push(o);
    }
    return out;
  }

  g.Calc = { PERTES, bilan, duree, arret, dist, cumul, projette, parCout, parPrix, preselection, nbArrets, lirePrix, reseau, regroupe };
  if (typeof module !== 'undefined') module.exports = g.Calc;
})(typeof window !== 'undefined' ? window : globalThis);
