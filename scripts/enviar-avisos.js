// Envía avisos al celular de los comercios (me gusta, comentarios, seguidores y novedades).
// Lo ejecuta GitHub cada 5 minutos. No necesita plan de pago de Firebase.
const admin = require('firebase-admin');
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const SITE = 'https://anunciatecr.com/';
const VENTANA = 30 * 60 * 1000; // revisa 30 min hacia atrás y evita repetidos con la lista "enviados"

async function tokensDe(uids) {
  const out = [];
  const lista = [...new Set(uids)].filter(Boolean);
  for (let i = 0; i < lista.length; i += 10) {
    const q = await db.collection('pushTokens').where('uid', 'in', lista.slice(i, i + 10)).get();
    q.forEach(d => out.push(d.id));
  }
  return out;
}

async function enviar(uids, title, body, link) {
  const tokens = await tokensDe(uids);
  const url = link || SITE;
  for (let i = 0; i < tokens.length; i += 500) {
    const lote = tokens.slice(i, i + 500);
    const r = await admin.messaging().sendEachForMulticast({
      tokens: lote,
      notification: { title, body },
      data: { link: url },
      webpush: { fcmOptions: { link: url }, notification: { icon: SITE + 'icon-192.png' } }
    });
    await Promise.all(r.responses.map((x, k) =>
      (!x.success && /not-registered|invalid-registration/.test(x.error?.code || ''))
        ? db.collection('pushTokens').doc(lote[k]).delete() : null));
    console.log(`Enviados ${r.successCount} de ${lote.length}: ${title}`);
  }
}

(async () => {
  const ahora = Date.now();
  const stRef = db.doc('config/pushState');
  const st = (await stRef.get()).data() || {};
  const desde = (st.lastTs || ahora - 10 * 60 * 1000) - VENTANA;
  const yaEnviados = new Set(st.sent || []);
  const nuevos = [];

  // 1) Interacciones: me gusta, comentarios, seguidores
  const ev = await db.collection('events').where('ts', '>', desde).get();
  const porNegocio = {};
  ev.forEach(d => {
    const e = d.data();
    if (!['lk', 'cm', 'fw'].includes(e.type) || yaEnviados.has(d.id)) return;
    nuevos.push(d.id);
    (porNegocio[e.bid] = porNegocio[e.bid] || []).push(e);
  });
  for (const [bid, lista] of Object.entries(porNegocio)) {
    const b = await db.doc('businesses/' + bid).get();
    const owner = b.exists && b.data().owner;
    if (!owner) continue;
    let title, body;
    if (lista.length === 1) {
      const e = lista[0], quien = e.name || 'Alguien';
      [title, body] = {
        lk: ['Nuevo me gusta', `A ${quien} le gustó tu publicación`],
        cm: ['Nuevo comentario', `${quien} comentó: ${(e.text || '').slice(0, 80)}`],
        fw: ['Nuevo seguidor', `${quien} empezó a seguir tu negocio`]
      }[e.type];
    } else {
      title = 'Novedades en tu negocio';
      body = `Tienes ${lista.length} interacciones nuevas. Entra a ver.`;
    }
    await enviar([owner], title, body, SITE + '#/perfil');
  }

  // 2) Novedades del administrador (van a todos los comercios aprobados)
  const an = await db.collection('announcements').where('ts', '>', desde).get();
  for (const d of an.docs) {
    if (yaEnviados.has('a' + d.id)) continue;
    nuevos.push('a' + d.id);
    const a = d.data();
    const negs = await db.collection('businesses').where('status', '==', 'approved').get();
    await enviar(negs.docs.map(x => x.data().owner), a.t || 'Novedad de AnunciateCR', (a.d || '').slice(0, 120));
  }

  // 3) Publicaciones nuevas: avisar a quienes siguen ese negocio (excepto al dueño)
  const ps = await db.collection('posts').where('ts', '>', desde).get();
  const porBid = {};
  ps.forEach(d => {
    if (yaEnviados.has('p' + d.id)) return;
    nuevos.push('p' + d.id);
    (porBid[d.data().bid] = porBid[d.data().bid] || []).push(d.data());
  });
  for (const [bid, lista] of Object.entries(porBid)) {
    if (!bid) continue;
    const b = await db.doc('businesses/' + bid).get();
    if (!b.exists || (b.data().status || 'approved') !== 'approved') continue;
    const seguidores = await db.collection('users').where('following', 'array-contains', bid).get();
    const uids = seguidores.docs.map(x => x.id).filter(u => u !== b.data().owner);
    if (!uids.length) continue;
    const nombre = b.data().name || 'Un negocio que sigues';
    const title = `Nueva publicación de ${nombre}`;
    const body = lista.length === 1
      ? (lista[0].text || 'Publicó contenido nuevo. ¡Échale un vistazo!').slice(0, 110)
      : `${nombre} publicó ${lista.length} veces. Entra a ver las novedades.`;
    await enviar(uids, title, body, SITE + '#/negocio/' + bid);
  }

  await stRef.set({ lastTs: ahora, sent: [...yaEnviados, ...nuevos].slice(-2000) });
  console.log('Listo. Interacciones y novedades nuevas:', nuevos.length);
})().catch(e => { console.error(e); process.exit(1); });
