// Interface : carte, recherche, téléchargement des bornes, affichage.
// Rien de personnel ici : Maison, trajet en cours et réglages restent dans la mémoire du téléphone.
(function () {
  const $ = s => document.querySelector(s);
  const IGN = 'https://data.geopf.fr/';
  const GOUV = 'https://tabular-api.data.gouv.fr/api/resources/';
  const R_BORNES = '4ca78c71-4ea4-475d-bd3a-d4aef88f7bf8', R_PRIX = '93f34a75-845b-418b-82b8-99a248acab9e';
  const ZONE = { lonMin: -1.85, lonMax: 3.5, latMin: 42.65, latMax: 45.6 };
  const HEURE = 36e5, SEMAINE = 168 * HEURE;
  const COLONNES = 'id_station_itinerance,nom_station,nom_enseigne,nom_operateur,adresse_station,puissance_nominale,' +
    'prise_type_combo_ccs,prise_type_chademo,prise_type_2,gratuit,paiement_cb,tarification,condition_acces,horaires,' +
    'station_deux_roues,date_maj,consolidated_longitude,consolidated_latitude';
  const REPERES = [['Route', 13.2], ['Voie rapide', 16.2], ['110 km/h', 17.3], ['Longue distance', 20.4], ['130 km/h', 21.5]];
  const LIMITES = { batt: [0, 100, 1], conso: [8, 40, 0.1], reserve: [0, 60, 1], cap: [20, 100, 0.1] }; // min, max, pas

  // ---- Mémoire du téléphone ----
  const lire = (k, d) => { try { const v = JSON.parse(localStorage.getItem('mg4.' + k)); return v == null ? d : v; } catch (e) { return d; } };
  const ecrire = (k, v) => { try { v == null ? localStorage.removeItem('mg4.' + k) : localStorage.setItem('mg4.' + k, JSON.stringify(v)); } catch (e) { /* mémoire pleine ou bloquée */ } };
  // Les bornes sont trop lourdes pour localStorage : on utilise IndexedDB
  const base = () => new Promise((ok, ko) => {
    const r = indexedDB.open('mg4', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('b');
    r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error);
  });
  async function bd(mode, action) {
    try {
      const d = await base();
      return await new Promise((ok, ko) => {
        const tx = d.transaction('b', mode), r = action(tx.objectStore('b'));
        tx.oncomplete = () => { ok(r.result); d.close(); }; tx.onerror = tx.onabort = () => { ko(tx.error); d.close(); };
      });
    } catch (e) { return undefined; } // tant pis, on retéléchargera
  }
  const bdLire = k => bd('readonly', b => b.get(k));
  const bdEcrire = (k, v) => bd('readwrite', b => b.put(v, k));

  // ---- État ----
  const S = Object.assign({ batt: 80, conso: 20.4, reserve: 20, cap: 52.6 }, lire('reglages', {}));
  let maison = lire('maison', null);
  let pos = null, manuel = null, dest = null, trajet = null;   // position GPS, départ tapé, destination, itinéraire
  let rapides = [], lentes = [], lentesOk = false, avecLentes = false;
  let propositions = null, choisie = null, message = null;
  let nTrajet = 0, nBornes = 0, dernierTrajet = 0, attente = null; // numéros : une réponse en retard est ignorée
  let gpsRefuse = false, veille = null;
  // Batterie : dernière valeur saisie, moins ce que les km faits depuis ont consommé
  let battSure = false, kmAvant = 0, kmRef = null, reprise = null;

  const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const nb = (v, d) => v.toLocaleString('fr-FR', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 });
  const temps = m => { m = Math.round(m); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0'); };
  const s_ = n => n > 1 ? 's' : '';
  const depart = () => manuel || pos;
  const kmFaits = () => kmAvant + (trajet && kmRef != null ? Math.max(0, kmRef - restant()) : 0);
  const batterie = () => Math.max(0, S.batt - kmFaits() * S.conso / S.cap);
  const actuel = () => Object.assign({}, S, { batt: batterie() });

  async function json(url, essais) {
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url);
        if (r.ok) return await r.json();
        const e = new Error('Réponse ' + r.status); e.code = r.status; throw e;
      } catch (e) {
        if (i >= (essais == null ? 2 : essais) || (e.code >= 400 && e.code < 500 && e.code !== 429)) throw e;
        await new Promise(f => setTimeout(f, 700 * (i + 1)));
      }
    }
  }

  // ---- Carte ----
  // Un seul calque de dessin pour tout, sinon le trajet empêcherait de toucher les bornes
  const carte = L.map('carte', { zoomControl: false, renderer: L.canvas({ tolerance: 8 }) }).setView([44.1, 0.4], 7);
  L.tileLayer(IGN + 'wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    { maxZoom: 18, attribution: '© IGN' }).addTo(carte);
  carte.attributionControl.setPrefix(false);
  const cLentes = L.layerGroup(), cRapides = L.layerGroup().addTo(carte), cTrajet = L.layerGroup().addTo(carte), cRangs = L.layerGroup().addTo(carte);
  let pMoi = null;
  // Points plus petits quand on voit toute la région
  const rayon = lente => Math.max(2.5, Math.min(7, carte.getZoom() - 4)) - (lente ? 1 : 0);
  carte.on('zoomend', () => { cRapides.eachLayer(m => m.setRadius(rayon(false))); cLentes.eachLayer(m => m.setRadius(rayon(true))); });
  carte.on('popupopen popupclose', e => $('#zone-carte').classList.toggle('bulle', e.type === 'popupopen'));
  const couleur = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  const liens = st => {
    const c = st.lat + ',' + st.lon, a = 'target="_blank" rel="noopener noreferrer"';
    return `<div class="liens"><a ${a} href="https://www.google.com/maps/dir/?api=1&destination=${c}">Google Maps</a>` +
      `<a ${a} href="https://maps.apple.com/?daddr=${c}&dirflg=d">Plans</a><a ${a} href="https://waze.com/ul?ll=${c}&navigate=yes">Waze</a></div>`;
  };
  const prixTexte = st => st.prix == null ? 'Prix inconnu'
    : (st.prix ? nb(st.prix, 2) + ' €/kWh' : 'Gratuit') + ', ' + esc(st.src) + (st.frais ? ', avec des frais en plus (temps ou connexion)' : '');
  const details = st => (st.op && !st.nom.toLowerCase().includes(st.op.toLowerCase()) ? esc(st.op) + ', ' : '') +
    `${st.kw ? st.kw + ' kW' : 'puissance non déclarée'}, ${st.n} prise${s_(st.n)}` +
    `<br>${st.cb ? 'Carte bancaire acceptée' : 'Carte bancaire non confirmée'}` +
    (st.h ? `<br>Horaires : ${esc(st.h)}` : '') + (st.doute ? '<br>Type de prise mal déclaré, à vérifier' : '');

  function dessineBornes(groupe, liste, lente) {
    groupe.clearLayers();
    const c = couleur(lente ? '--lente' : '--accent'), bord = couleur('--carte');
    for (const st of liste) {
      L.circleMarker([st.lat, st.lon], { radius: rayon(lente), weight: 1, color: bord, fillColor: c, fillOpacity: 0.95 })
        .bindPopup(() => `<div class="popup"><b>${esc(st.nom)}</b><small>${details(st)}</small><small>${esc(st.adr)}</small><small>${prixTexte(st)}</small>${liens(st)}</div>`, { minWidth: 230, maxWidth: 270 })
        .addTo(groupe);
    }
  }
  function dessineTout() {
    if (avecLentes) { dessineBornes(cLentes, lentes, true); cLentes.addTo(carte); } else { cLentes.remove(); cLentes.clearLayers(); }
    dessineBornes(cRapides, rapides, false);
    dessineTrajet(); dessineMoi(); // par-dessus les bornes
  }
  function dessineTrajet(cadrer) {
    cTrajet.clearLayers(); cRangs.clearLayers();
    if (!trajet) return;
    const trace = choisie ? choisie.trace : trajet.pts;
    L.polyline(trace, { color: couleur('--carte'), weight: 9, opacity: 0.9, interactive: false }).addTo(cTrajet);
    L.polyline(trace, { color: couleur('--route'), weight: 5, opacity: 1, interactive: false }).addTo(cTrajet);
    L.circleMarker([dest.lat, dest.lon], { radius: 8, weight: 3, color: couleur('--carte'), fillColor: couleur('--alerte'), fillOpacity: 1, interactive: false }).addTo(cTrajet);
    (propositions ? propositions.liste : []).forEach((p, i) => {
      L.marker([p.st.lat, p.st.lon], { icon: L.divIcon({ className: '', html: `<div class="rang">${i + 1}</div>`, iconSize: [28, 28] }), title: p.st.nom, zIndexOffset: -10 * i })
        .on('click', () => montre(p, true)).addTo(cRangs);
    });
    if (cadrer) carte.fitBounds(L.latLngBounds(trajet.pts), { padding: [24, 24], animate: false });
  }
  function dessineMoi() {
    const d = depart();
    if (pMoi) { pMoi.remove(); pMoi = null; }
    if (d) pMoi = L.circleMarker([d.lat, d.lon], { radius: 8, weight: 3, color: '#fff', fillColor: '#1a73e8', fillOpacity: 1, interactive: false }).addTo(carte);
  }

  // ---- Itinéraire : une demande toutes les 250 ms au plus (l'IGN en accepte 5 par seconde) ----
  let prochain = 0;
  async function itineraire(a, b, via) {
    const t = Math.max(Date.now(), prochain); prochain = t + 250;
    await new Promise(f => setTimeout(f, t - Date.now()));
    const p = x => x.lon.toFixed(5) + ',' + x.lat.toFixed(5);
    const d = await json(IGN + `navigation/itineraire?resource=bdtopo-osrm&profile=car&optimization=fastest&start=${p(a)}&end=${p(b)}` +
      (via ? '&intermediates=' + p(via) : '') + '&distanceUnit=meter&timeUnit=second&getSteps=false');
    if (!d.geometry || !(d.distance >= 0)) throw new Error('Trajet introuvable');
    return { km: d.distance / 1000, min: d.duration / 60, etapes: d.portions.map(x => x.distance / 1000), pts: allege(d.geometry.coordinates) };
  }
  // Enlève les points trop serrés (moins de 60 m) : calculs plus rapides
  function allege(co) {
    const out = [];
    co.forEach((c, i) => {
      const p = [c[1], c[0]];
      if (!i || i === co.length - 1 || Calc.dist(out[out.length - 1], p) > 0.06) out.push(p);
    });
    return out;
  }

  // ---- Km restants ----
  function restant() {
    if (!trajet.gps || !pos) return trajet.km;
    const p = Calc.projette([pos.lat, pos.lon], trajet.pts, trajet.cum);
    trajet.ecart = p.ecart;
    return Math.max(0, trajet.km * (1 - p.km / (trajet.cum[trajet.cum.length - 1] || 1)));
  }

  // On garde le trajet en cours : le téléphone peut fermer l'appli pendant que Waze te guide
  function garde() {
    ecrire('trajet', dest && trajet && trajet.gps ? { dest, kmRef, kmAvant, le: Date.now() } : null);
  }

  // nouveau = true : nouvelle destination ou nouveau départ. false : simple recalcul en route.
  async function nouveauTrajet(nouveau) {
    const d = depart(), n = ++nTrajet;
    if (nouveau || !dest) {
      nBornes++; // la recherche de bornes en cours ne sert plus
      kmAvant = kmFaits(); kmRef = null; trajet = null; propositions = null; choisie = null;
      message = dest && d ? { texte: 'Calcul du trajet…' } : null;
      dessineTrajet(); affiche();
    }
    if (!dest) return garde();
    if (!d) return;
    dernierTrajet = Date.now();
    const gps = !manuel;
    try {
      const t = await itineraire(d, dest);
      if (n !== nTrajet) return;
      t.cum = Calc.cumul(t.pts); t.cache = new Map(); t.gps = gps;
      t.ancre = { lat: d.lat, lon: d.lon, km: t.km };
      kmAvant = reprise && gps && reprise.dest === dest ? reprise.kmAvant + Math.max(0, reprise.kmRef - t.km) : kmFaits();
      reprise = null; trajet = t; kmRef = t.km; propositions = null; choisie = null; message = null;
      garde(); dessineTrajet(nouveau); chercheBornes();
    } catch (e) {
      if (n !== nTrajet || trajet) return; // en route : on garde l'ancien trajet et on réessaiera
      message = { texte: 'Trajet impossible à calculer. Vérifie ta connexion et les adresses, puis réessaie.', reessayer: true };
      affiche();
    }
  }

  // Présélection à vol d'oiseau, puis vrai trajet passant par chaque borne.
  // doux = true : on laisse l'ancienne liste affichée pendant le calcul.
  async function chercheBornes(doux) {
    const n = ++nBornes, t = trajet;
    clearTimeout(attente);
    if (!t) return;
    const km = restant(), stations = avecLentes ? rapides.concat(lentes) : rapides;
    if (Calc.bilan(km, actuel()).manque <= 0 || !stations.length) {
      propositions = null; choisie = null; affiche(); dessineTrajet(); return;
    }
    if (!doux || !propositions) { propositions = { enCours: true, liste: [] }; choisie = null; }
    affiche();
    // Point de départ du calcul : ma position, sauf si j'ai bougé de moins de 300 m
    if (t.gps && pos && Calc.dist([pos.lat, pos.lon], [t.ancre.lat, t.ancre.lon]) > 0.3) t.ancre = { lat: pos.lat, lon: pos.lon, km };
    const a = t.ancre, r = actuel(), part = a.km / (t.km || 1), direct = t.min * part;
    const i0 = t.cum.findIndex(c => c >= (1 - part) * t.cum[t.cum.length - 1]);
    const pts = t.pts.slice(Math.max(0, Math.min(i0 - 1, t.pts.length - 2)));

    let bonnes = [], erreurs = 0, premier = false;
    // D'abord avec un seul arrêt ; si aucune borne ne convient vraiment, premier arrêt d'une série
    for (const plusieurs of [false, true]) {
      const pre = Calc.preselection(stations, pts, a.km, r, 24, plusieurs);
      premier = pre.premier; bonnes = [];
      // 8 bornes d'abord ; on continue seulement s'il en reste moins de 3 valables
      for (let i = 0; i < pre.liste.length && (i < 8 || bonnes.length < 3); i += 8) {
        await Promise.all(pre.liste.slice(i, i + 8).map(async c => {
          const cle = c.st.id + c.st.kw + '|' + a.lat + ',' + a.lon;
          try {
            let v = t.cache.get(cle);
            if (!v) { v = await itineraire(a, dest, c.st); t.cache.set(cle, v); }
            const x = Calc.arret(v.etapes[0], v.etapes[1], c.st, r, premier);
            if (x.ok) bonnes.push(Object.assign(x, { st: c.st, km1: v.etapes[0], km2: v.etapes[1], detour: Math.max(0, v.km - a.km), detourMin: Math.max(0, v.min - direct), trace: v.pts }));
          } catch (e) { erreurs++; }
        }));
        if (n !== nBornes) return;
      }
      if (bonnes.length || premier || erreurs) break;
    }
    bonnes.sort(premier ? Calc.parPrix : Calc.parCout);
    propositions = { premier, liste: bonnes, erreur: !bonnes.length && erreurs > 0, km };
    choisie = null;
    affiche(); dessineTrajet();
  }

  // ---- Affichage du résultat ----
  function affiche() {
    montreReglages();
    if (!trajet) {
      const t = message ? message.texte : !depart()
        ? (gpsRefuse ? 'Je n\'ai pas ta position. Tape ton départ en haut.' : 'Je cherche ta position. Tu peux aussi taper ton départ en haut.')
        : 'Choisis une destination pour savoir combien charger.';
      $('#synthese').innerHTML = `<p class="vide">${esc(t)}</p>` + (message && message.reessayer ? '<button class="btn" data-act="reessayer">Réessayer</button>' : '');
      $('#liste').innerHTML = '';
      return;
    }
    afficheSynthese();
    $('#liste').innerHTML = Calc.bilan(restant(), actuel()).manque > 0 ? listeHtml() : '';
  }
  let dernierHaut = '';
  function afficheSynthese() {
    const h = syntheseHtml();
    if (h !== dernierHaut || !$('#synthese .km')) $('#synthese').innerHTML = dernierHaut = h; // ne touche à rien si rien ne change
  }

  function syntheseHtml() {
    const r = actuel(), km = restant(), b = Calc.bilan(km, r), arrets = Calc.nbArrets(km, r);
    let h = `<div class="km"><span><b>${nb(km)} km</b> restants</span><span>${temps(km / (trajet.km || 1) * trajet.min)} de route</span></div>`;
    if (b.manque <= 0) {
      h += `<div class="gros assez"><div><strong>0<small>kWh</small></strong><span>à ajouter</span></div>` +
        `<div><strong>${nb(Math.floor(b.arrivee))}<small>%</small></strong><span>à l'arrivée</span></div></div>` +
        `<p class="phrase">Tu peux y aller sans recharger, ta réserve de ${nb(S.reserve)} % est respectée.</p>`;
    } else {
      const p = propositions, finie = p && !p.enCours, une = p && p.liste[0];
      const plusieurs = finie && p.liste.length ? p.premier : arrets > 1;
      let pct = finie || (!rapides.length && !enTelechargement) ? '–' : '…', sous = 'à atteindre';
      if (b.cible <= 100) { pct = nb(Math.ceil(b.cible)); sous = 'à atteindre avant de partir'; }
      else if (une) { pct = nb(Math.ceil(une.cible)); sous = 'à atteindre à la borne 1'; }
      h += `<div class="gros manque"><div><strong>${nb(b.manque, b.manque < 100 ? 1 : 0)}<small>kWh</small></strong><span>qui manquent</span></div>` +
        `<div><strong>${pct}<small>%</small></strong><span>${sous}</span></div></div><p class="phrase">` +
        (plusieurs ? `<b>Une seule recharge ne suffit pas.</b> Compte environ ${Math.max(2, arrets)} arrêts. Je te propose le premier, en chargeant à 80 %.`
          : b.cible <= 100 ? 'Charge avant de partir, ou arrête-toi une fois en route.'
            : 'Même avec 100 % au départ, il faut s\'arrêter. Une recharge en route suffit.') + '</p>';
    }
    const ok = '</span><button class="btn" data-act="battok">C\'est bon</button></div>';
    if (estimee()) h += `<div class="info action"><span>Batterie estimée à ${nb(r.batt)} % après ${nb(kmFaits())} km. Corrige-la si la voiture affiche autre chose.${ok}`;
    else if (!battSure) h += `<div class="info action"><span>Calculé avec ${nb(S.batt)} % de batterie. Vérifie que la voiture affiche bien ça.${ok}`;
    const dehors = x => x.lon < ZONE.lonMin || x.lon > ZONE.lonMax || x.lat < ZONE.latMin || x.lat > ZONE.latMax;
    if (dehors(dest) || dehors(trajet.ancre)) h += '<div class="info">Ce trajet sort de ta zone (Sud-Ouest). Je ne connais pas les bornes au-delà.</div>';
    return h;
  }

  function listeHtml() {
    const p = propositions;
    if (!p && !rapides.length) return enTelechargement ? '<p class="vide">Les bornes se chargent, la liste arrive.</p>'
      : '<p class="vide">Les bornes n\'ont pas pu être chargées.</p><button class="btn" data-act="maj">Réessayer</button>';
    if (!p || p.enCours) return '<p class="vide">Je compare les bornes proches du trajet…</p>';
    if (p.erreur) return '<p class="vide">Le service d\'itinéraire ne répond pas.</p><button class="btn" data-act="bornes">Réessayer</button>';
    if (!p.liste.length) return `<div class="info">Aucune borne ${avecLentes ? '' : 'rapide '}atteignable sans passer sous ta réserve. Charge avant de partir${avecLentes ? '' : ', ou affiche aussi les lentes'}.</div>`;
    const n = p.liste.length;
    return `<h3>${p.premier ? 'Premier arrêt' : 'Où recharger'}</h3><p class="note">${p.premier ? 'Du kWh le moins cher au plus cher' : 'De la recharge la moins chère à la plus chère'}, ${n} borne${s_(n)} comparée${s_(n)}.</p>` +
      p.liste.map((c, i) => {
        const apres = p.premier ? Calc.nbArrets(c.km2, Object.assign({}, S, { batt: 80 })) : 0;
        return `<article class="borne" data-i="${i}">
        <button class="tete" data-act="montre"><span class="rang">${i + 1}</span><span class="nom">${esc(c.st.nom)}<small>${details(c.st)}</small></span>
        <span class="cout${c.cout == null ? ' inconnu' : ''}">${c.cout == null ? 'Prix inconnu' : c.cout ? (c.st.frais ? 'dès ' : '') + nb(c.cout, 2) + ' €' : 'Gratuit'}</span></button>
        <div class="chiffres">
          <div><b>${nb(Math.floor(c.arr))} %</b>en arrivant</div><div><b>${nb(Math.ceil(c.cible))} %</b>à atteindre</div><div><b>${nb(c.ajout, 1)} kWh</b>à ajouter</div>
          <div><b>≈ ${temps(c.min)}</b>de charge</div><div><b>+ ${nb(c.detour, c.detour < 10 ? 1 : 0)} km</b>de détour</div><div><b>+ ${temps(c.detourMin)}</b>de route</div>
        </div>
        <p class="note">Borne à ${nb(c.km1)} km. ${nb(c.paye, 1)} kWh payés, pertes comprises.${c.st.prix == null ? '' : ' ' + prixTexte(c.st) + '.'}</p>
        ${p.premier ? `<p class="note">Ensuite : ${nb(c.km2)} km, ${apres ? `encore ${apres} arrêt${s_(apres)}` : 'sans autre arrêt'}.</p>` : ''}
        ${liens(c.st)}</article>`;
      }).join('');
  }

  function montre(c, defile) {
    choisie = c; dessineTrajet();
    if (!defile) return carte.setView([c.st.lat, c.st.lon], 13);
    const a = document.querySelector(`.borne[data-i="${propositions.liste.indexOf(c)}"]`);
    if (a) a.scrollIntoView({ block: 'start' });
  }

  $('#resultat').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'montre') montre(propositions.liste[+b.closest('.borne').dataset.i]);
    if (act === 'reessayer') nouveauTrajet(true);
    if (act === 'bornes') chercheBornes();
    if (act === 'maj') { actualise(); affiche(); }
    if (act === 'battok') regle('batt', batterie());
  });

  // ---- Réglages ----
  const estimee = () => kmFaits() * S.conso / S.cap >= 1; // au moins 1 % consommé depuis la saisie
  function regle(cle, v) {
    const [min, max, pas] = LIMITES[cle];
    if (Number.isFinite(v)) {
      S[cle] = +(Math.round(Math.min(max, Math.max(min, v)) / pas) * pas).toFixed(1);
      if (cle === 'batt') { battSure = true; kmAvant = 0; kmRef = trajet ? restant() : null; reprise = null; garde(); }
      ecrire('reglages', S);
    }
    montreReglages(true);
    if (!trajet) return;
    nBornes++; propositions = null; choisie = null; affiche();
    clearTimeout(attente); attente = setTimeout(chercheBornes, 500);
  }
  function montreReglages(force) {
    document.querySelectorAll('.pas').forEach(p => {
      const cle = p.dataset.cle, c = p.querySelector('input');
      if (force || c !== document.activeElement) c.value = cle === 'conso' ? nb(S.conso, 1) : nb(cle === 'batt' ? batterie() : S.reserve);
      if (cle !== 'batt') return;
      p.querySelector('span').textContent = estimee() ? 'Batterie estimée' : battSure ? 'Batterie %' : 'Batterie à vérifier';
      p.classList.toggle('douteux', estimee() || !battSure);
    });
    $('#cap').value = nb(S.cap, 1);
  }
  const nombre = t => parseFloat(String(t).replace(',', '.'));
  document.querySelectorAll('.pas').forEach(p => {
    const cle = p.dataset.cle, champ = p.querySelector('input'), pas = LIMITES[cle][2];
    const change = d => regle(cle, (cle === 'batt' ? Math.round(batterie()) : S[cle]) + d);
    p.querySelectorAll('button').forEach((b, i) => {
      const d = i ? pas : -pas; let debut = null, suite = null, repete = false;
      const stop = () => { clearTimeout(debut); clearInterval(suite); };
      b.addEventListener('click', () => { if (!repete) change(d); repete = false; });
      // Appui long : ça défile
      b.addEventListener('pointerdown', () => { repete = false; stop(); debut = setTimeout(() => { repete = true; suite = setInterval(() => change(d), 70); }, 450); });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(n => b.addEventListener(n, stop));
      b.addEventListener('contextmenu', e => e.preventDefault());
    });
    champ.addEventListener('focus', () => champ.select());
    champ.addEventListener('change', () => regle(cle, nombre(champ.value)));
    champ.addEventListener('keydown', e => { if (e.key === 'Enter') champ.blur(); });
  });
  // Les repères de conso s'affichent dès qu'on touche à la conso
  $('#reperes').innerHTML = REPERES.map(r => `<button data-v="${r[1]}">${r[0]} <b>${nb(r[1], 1)}</b></button>`).join('');
  $('#reperes').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { regle('conso', +b.dataset.v); $('#reperes').hidden = true; } });
  ['pointerdown', 'focusin'].forEach(n => document.addEventListener(n, e => {
    $('#reperes').hidden = !(e.target.closest && e.target.closest('#reperes, .pas[data-cle=conso]'));
  }));
  $('#cap').addEventListener('change', e => regle('cap', nombre(e.target.value)));

  // ---- Recherche d'adresse ----
  const sugg = $('#suggestions');
  let champActif = null, resultats = [], frappe = null, nRecherche = 0, pourMaison = false;
  function fermeListe() { sugg.hidden = true; resultats = []; nRecherche++; clearTimeout(frappe); }
  async function cherche(champ) {
    const q = champ.value.trim(), n = ++nRecherche; champActif = champ; resultats = [];
    if (q.length < 3) { sugg.hidden = true; return; }
    let h;
    try {
      const d = await json(IGN + 'geocodage/completion/?text=' + encodeURIComponent(q) + '&type=PositionOfInterest,StreetAddress&maximumResponses=6', 1);
      if (n !== nRecherche) return;
      resultats = (d.results || []).map(r => ({ nom: r.fulltext, lat: r.y, lon: r.x })).filter((r, i, l) => l.findIndex(x => x.nom === r.nom) === i);
      h = resultats.length ? resultats.map((r, i) => `<li><button data-i="${i}">${esc(r.nom)}</button></li>`).join('') : '<li><p>Aucun résultat. Ajoute la ville ou le code postal.</p></li>';
    } catch (e) {
      if (n !== nRecherche) return;
      h = '<li><p>Recherche indisponible. Vérifie ta connexion.</p></li>';
    }
    sugg.innerHTML = (pourMaison && champ.id === 'dest' ? '<li><p>L\'adresse choisie sera enregistrée comme Maison.</p></li>' : '') + h;
    sugg.hidden = false;
  }
  function choisit(r) {
    const champ = champActif; fermeListe(); champ.value = r.nom; champ.blur();
    if (champ.id === 'depart') { manuel = r; dessineMoi(); carte.setView([r.lat, r.lon], 11); }
    else { if (pourMaison) { maison = r; ecrire('maison', r); montreMaison(); } attendMaison(false); dest = r; }
    nouveauTrajet(true);
  }
  ['#dest', '#depart'].forEach(id => {
    const c = $(id);
    c.addEventListener('focus', () => c.select());
    c.addEventListener('input', () => {
      clearTimeout(frappe); frappe = setTimeout(() => cherche(c), 250);
      if (c.value) return;
      fermeListe();
      if (id === '#depart' && manuel) { manuel = null; dessineMoi(); nouveauTrajet(true); }
      if (id === '#dest' && dest) { dest = null; nouveauTrajet(true); }
    });
    c.addEventListener('keydown', async e => {
      if (e.key === 'Escape') fermeListe();
      if (e.key !== 'Enter') return;
      clearTimeout(frappe); await cherche(c); if (resultats[0]) choisit(resultats[0]);
    });
  });
  sugg.addEventListener('click', e => { const b = e.target.closest('button'); if (b) choisit(resultats[+b.dataset.i]); });
  document.addEventListener('pointerdown', e => {
    if (e.target.closest('header')) return;
    fermeListe(); if (!$('#dest').value) attendMaison(false);
  });

  function attendMaison(oui) { pourMaison = oui; $('#dest').placeholder = oui ? 'Tape l\'adresse de Maison' : 'Où vas-tu ?'; }
  $('#maison').addEventListener('click', () => {
    fermeListe();
    if (maison) { attendMaison(false); dest = Object.assign({}, maison, { nom: 'Maison' }); $('#dest').value = 'Maison'; return nouveauTrajet(true); }
    attendMaison(true); $('#dest').value = ''; $('#dest').focus();
  });
  function montreMaison() { $('#maison-txt').textContent = maison ? maison.nom : 'Pas encore enregistrée'; $('#maison-oubli').hidden = !maison; }
  $('#maison-oubli').addEventListener('click', () => { maison = null; ecrire('maison', null); montreMaison(); });

  // ---- GPS ----
  function suisMoi() {
    if (!navigator.geolocation) { gpsRefuse = true; return affiche(); }
    if (veille != null) navigator.geolocation.clearWatch(veille);
    veille = navigator.geolocation.watchPosition(bouge, () => {
      if (pos) return; // simple coupure
      gpsRefuse = true; $('#depart').placeholder = 'Tape ton départ';
      if (!trajet) affiche();
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  }
  let dernierAffichage = 0;
  function bouge(p) {
    const avant = pos;
    pos = { lat: p.coords.latitude, lon: p.coords.longitude, t: p.timestamp };
    gpsRefuse = false; $('#depart').placeholder = 'Ma position';
    let v = p.coords.speed; // m/s, parfois absente : on la calcule
    if (v == null && avant && pos.t > avant.t && p.coords.accuracy < 50) v = Calc.dist([avant.lat, avant.lon], [pos.lat, pos.lon]) * 1e6 / (pos.t - avant.t);
    $('#roule').hidden = !(v > 4); // environ 15 km/h
    if (manuel) return;
    dessineMoi();
    if (!avant) { if (!dest) carte.setView([pos.lat, pos.lon], 11); return nouveauTrajet(true); }
    if (!trajet) { if (dest && message && message.reessayer && Date.now() - dernierTrajet > 30000) nouveauTrajet(true); return; }
    const km = restant();
    // Sorti du tracé : nouveau calcul, au plus toutes les 30 s
    if (trajet.ecart > 0.5 && Date.now() - dernierTrajet > 30000) return nouveauTrajet(false);
    if (Date.now() - dernierAffichage < 3000) return;
    dernierAffichage = Date.now();
    montreReglages(); afficheSynthese();
    if (propositions && !propositions.enCours && propositions.km - km > 10) chercheBornes(true); // liste refaite tous les 10 km
  }
  $('#gps').addEventListener('click', () => {
    const change = !!manuel; manuel = null; $('#depart').value = '';
    if (!pos) suisMoi();
    else { dessineMoi(); carte.setView([pos.lat, pos.lon], 12); }
    if (change) nouveauTrajet(true);
  });

  // ---- Téléchargement des bornes ----
  async function telecharge(filtre, avance) {
    const url = `${GOUV}${R_BORNES}/data/?page_size=200&columns=${COLONNES}&consolidated_longitude__greater=${ZONE.lonMin}&consolidated_longitude__less=${ZONE.lonMax}` +
      `&consolidated_latitude__greater=${ZONE.latMin}&consolidated_latitude__less=${ZONE.latMax}&${filtre}&page=`;
    const un = await json(url + 1), pages = Math.ceil(un.meta.total / 200), lots = [un.data];
    let p = 2, faites = 1;
    await Promise.all([1, 2, 3, 4, 5, 6].map(async () => {
      while (p <= pages) { const q = p++; lots[q - 1] = (await json(url + q)).data; avance(++faites / pages); }
    }));
    return lots.flat();
  }
  // Si le relevé de prix est en panne : dernier relevé connu (son mois reste affiché), sinon « prix inconnu »
  async function prix() {
    try {
      const d = (await json(GOUV + R_PRIX + '/data/?page_size=200')).data, mois = d.map(x => x.mois).sort().pop(), o = {};
      d.filter(x => x.mois === mois && x.serie.startsWith('op:') && x.prix_median_eur_kwh > 0)
        .forEach(x => { o[x.serie.slice(3)] = { prix: x.prix_median_eur_kwh, mois: mois.split('-').reverse().join('/') }; });
      await bdEcrire('prix', o);
      return o;
    } catch (e) { return (await bdLire('prix')) || {}; }
  }
  const statut = t => { $('#chargement').textContent = t || ''; $('#chargement').hidden = !t; };
  const majTexte = d => { $('#maj-txt').textContent = d ? 'Mises à jour le ' + new Date(d).toLocaleDateString('fr-FR') : 'Pas encore chargées'; };
  let enTelechargement = false;
  async function actualise() {
    if (enTelechargement) return;
    enTelechargement = true; $('#maj').disabled = true;
    try {
      statut('Chargement des bornes…');
      const [reseaux, f] = await Promise.all([prix(), telecharge('puissance_nominale__greater=50', a => statut(`Bornes rapides ${Math.round(a * 100)} %`))]);
      rapides = Calc.regroupe(f, reseaux, new Date()); dessineTout();
      if (trajet) chercheBornes();
      await bdEcrire('rapides', rapides);
      const l = await telecharge('puissance_nominale__strictly_less=50', a => statut(`Bornes lentes ${Math.round(a * 100)} %`));
      lentes = Calc.regroupe(l, reseaux, new Date()); lentesOk = true;
      await bdEcrire('lentes', lentes); await bdEcrire('date', Date.now()); majTexte(Date.now());
      if (avecLentes) { dessineTout(); if (trajet) chercheBornes(); }
      statut('');
    } catch (e) {
      statut(rapides.length ? 'Mise à jour interrompue, j\'utilise les bornes en mémoire' : 'Bornes indisponibles. Réessaie depuis les réglages.');
      setTimeout(() => statut(''), 8000);
    }
    enTelechargement = false; $('#maj').disabled = false;
    if (!rapides.length) affiche();
  }
  $('#maj').addEventListener('click', () => { $('#reglages').close(); actualise(); });
  $('#filtre').addEventListener('click', () => {
    avecLentes = !avecLentes;
    $('#filtre').setAttribute('aria-pressed', avecLentes); $('#filtre').textContent = avecLentes ? 'Rapides et lentes' : 'Voir aussi les lentes';
    if (avecLentes && !lentesOk) actualise();
    dessineTout(); if (trajet) chercheBornes();
  });

  // ---- Clair / sombre ----
  const nuit = matchMedia('(prefers-color-scheme: dark)');
  function theme() {
    const t = lire('theme', 'auto'), sombre = t === 'sombre' || (t === 'auto' && nuit.matches);
    document.documentElement.dataset.theme = sombre ? 'sombre' : 'clair';
    $('meta[name=theme-color]').content = sombre ? '#0c1211' : '#eef1f0'; $('#theme').value = t;
    dessineTout();
  }
  nuit.addEventListener('change', theme);
  $('#theme').addEventListener('change', e => { ecrire('theme', e.target.value); theme(); });

  // ---- Fenêtres ----
  $('#ouvrir-reglages').addEventListener('click', () => $('#reglages').showModal());
  $('#reglages .fermer').addEventListener('click', () => $('#reglages').close());
  $('#accueil button').addEventListener('click', () => $('#accueil').close());

  // ---- Démarrage ----
  (async () => {
    const r = lire('trajet', null);
    if (r && Date.now() - r.le < 6 * HEURE) { dest = r.dest; reprise = r; $('#dest').value = dest.nom; }
    theme(); montreMaison(); affiche();
    $('#accueil').showModal();
    suisMoi();
    new ResizeObserver(() => carte.invalidateSize()).observe($('#carte'));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); // demande au téléphone de ne pas effacer les bornes
    const [f, l, date] = await Promise.all([bdLire('rapides'), bdLire('lentes'), bdLire('date')]);
    if (f) rapides = f;
    if (l) { lentes = l; lentesOk = true; }
    majTexte(date);
    if (rapides.length) { dessineTout(); if (trajet) chercheBornes(); }
    if (!date || !rapides.length || Date.now() - date > SEMAINE) actualise();
  })();
})();
