// Tests des migrations Mida (US01 + US02) sur un vrai moteur PostgreSQL
// embarqué (PGlite), sans Docker ni projet Supabase.
// Lancement : cd supabase/tests && npm install && npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const ici = dirname(fileURLToPath(import.meta.url));
const racine = join(ici, '..');
const db = new PGlite({ extensions: { pgcrypto } });

// --- mise en place : environnement Supabase simulé + migrations + données
await db.exec(readFileSync(join(ici, 'supabase-stub.sql'), 'utf8'));
for (const f of readdirSync(join(racine, 'migrations')).sort()) {
  await db.exec(readFileSync(join(racine, 'migrations', f), 'utf8'));
}
await db.exec(readFileSync(join(racine, 'seed.sql'), 'utf8'));
// Le seed doit pouvoir être relancé sans erreur ni doublon
await db.exec(readFileSync(join(racine, 'seed.sql'), 'utf8'));

const ids = Object.fromEntries(
  (await db.query('select email, id from auth.users')).rows.map((r) => [r.email.split('@')[0], r.id]),
);

// Dans une transaction, chaque requête est isolée par un point de sauvegarde :
// une erreur attendue (accès refusé) ne bloque pas les requêtes suivantes.
let enTransaction = false;
async function requete(sql, params) {
  if (!enTransaction) return db.query(sql, params);
  await db.exec('savepoint q');
  try {
    const r = await db.query(sql, params);
    await db.exec('release savepoint q');
    return r;
  } catch (e) {
    await db.exec('rollback to savepoint q');
    throw e;
  }
}

/**
 * Exécute fn en tant qu'utilisateur (ou visiteur si email = null), puis annule tout.
 * `preparation` (SQL facultatif) est exécuté avant, avec tous les droits.
 */
async function en(utilisateur, fn, preparation) {
  await debut();

  try {
    if (preparation) await db.exec(preparation);
    if (utilisateur === null) {
      await db.exec('set local role anon');
    } else {
      await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids[utilisateur]]);
      await db.exec('set local role authenticated');
    }
    return await fn();
  } finally {
    await fin();
  }
}
async function debut() { await db.exec('begin'); enTransaction = true; }
async function fin() { enTransaction = false; await db.exec('rollback'); }
const lignes = async (sql, params = []) => (await requete(sql, params)).rows;
const numeros = async () => (await lignes('select numero from public.commandes order by numero')).map((r) => Number(r.numero));
const nbModifiees = async (sql, params = []) => (await requete(sql, params)).affectedRows;

// =====================================================================
// US01 — modèle de données
// =====================================================================
test('US01 · toutes les tables du modèle existent', async () => {
  const tables = (await lignes(`select tablename from pg_tables where schemaname = 'public' order by 1`)).map((r) => r.tablename);
  for (const t of ['profiles', 'adresses', 'restaurants', 'categories_menu', 'plats', 'commandes',
                   'lignes_commande', 'paiements', 'livraisons', 'avis', 'livreurs', 'documents_livreur',
                   'categories_restaurant', 'horaires', 'parametres', 'reclamations', 'notifications', 'device_tokens']) {
    assert.ok(tables.includes(t), `table manquante : ${t}`);
  }
});

test('US01 · le jeu de données de test est chargé (et relançable sans doublon)', async () => {
  const [c] = await lignes(`select
      (select count(*) from public.profiles)::int     as profils,
      (select count(*) from public.restaurants)::int  as restaurants,
      (select count(*) from public.plats)::int        as plats,
      (select count(*) from public.commandes)::int    as commandes,
      (select count(*) from public.lignes_commande)::int as lignes,
      (select count(*) from public.avis)::int         as avis`);
  assert.deepEqual(c, { profils: 11, restaurants: 4, plats: 13, commandes: 6, lignes: 9, avis: 2 });
});

test('US01 · contraintes : total cohérent, prix positif, catégorie du même restaurant', async () => {
  await assert.rejects(lignes(`update public.commandes set total = 1 where numero = 1042`), /check/i);
  await assert.rejects(lignes(`update public.plats set prix = -2 where nom = 'Fricassé'`), /check/i);
  // un plat d'El Kanoun ne peut pas être rangé dans une catégorie de Dar Zitouna
  await assert.rejects(lignes(`update public.plats set categorie_id = '30000000-0000-4000-8000-000000000001'
                               where id = '40000000-0000-4000-8000-000000000008'`), /foreign key/i);
  // impossible de supprimer une catégorie qui contient des plats
  await assert.rejects(lignes(`delete from public.categories_menu where id = '30000000-0000-4000-8000-000000000001'`), /foreign key/i);
});

test('US01 · la numérotation des commandes continue après le jeu de test', async () => {
  const [{ v }] = await lignes(`select nextval(pg_get_serial_sequence('public.commandes', 'numero')) as v`);
  assert.equal(Number(v), 1047);
});

// =====================================================================
// US02 — rôles et règles de sécurité
// =====================================================================
test('US02 · la RLS est activée sur toutes les tables', async () => {
  const sans = await lignes(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
                             where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`);
  assert.deepEqual(sans, []);
});

test('US02 · les 4 rôles existent', async () => {
  const roles = (await lignes(`select distinct role::text from public.profiles order by 1`)).map((r) => r.role);
  assert.deepEqual(roles, ['admin', 'client', 'livreur', 'responsable']);
});

test('US02 · un client ne lit que ses propres commandes', async () => {
  assert.deepEqual(await en('amine', numeros), [1040, 1042, 1046]);
  assert.deepEqual(await en('leila', numeros), [1043, 1044]);
  assert.deepEqual(await en('youssef', numeros), [1045]);
  // ni les lignes, ni les paiements des autres
  const lignesVues = await en('amine', () => lignes(`select distinct commande_id from public.lignes_commande`));
  assert.equal(lignesVues.length, 3);
  const paiements = await en('youssef', () => lignes(`select montant from public.paiements`));
  assert.deepEqual(paiements.map((p) => p.montant), ['25.500']);
});

test('US02 · un restaurant ne voit que ses commandes', async () => {
  assert.deepEqual(await en('zitouna', numeros), [1042, 1044, 1045]);
  assert.deepEqual(await en('kanoun', numeros), [1043, 1046]);
});

test('US02 · un restaurant ne peut modifier que son propre menu', async () => {
  await en('zitouna', async () => {
    // son plat : OK
    assert.equal(await nbModifiees(`update public.plats set prix = 19 where id = '40000000-0000-4000-8000-000000000001'`), 1);
    // le plat d'El Kanoun : aucune ligne touchée
    assert.equal(await nbModifiees(`update public.plats set prix = 1 where id = '40000000-0000-4000-8000-000000000008'`), 0);
    assert.equal(await nbModifiees(`delete from public.plats where id = '40000000-0000-4000-8000-000000000008'`), 0);
    // ajouter un plat chez El Kanoun : refusé
    await assert.rejects(lignes(`insert into public.plats (restaurant_id, categorie_id, nom, prix)
      values ('10000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000005', 'Intrus', 5)`), /row-level security/);
    // ajouter une catégorie à son propre menu : OK
    assert.equal(await nbModifiees(`insert into public.categories_menu (restaurant_id, nom)
      values ('10000000-0000-4000-8000-000000000001', 'Desserts')`), 1);
  });
});

test('US02 · visiteur (mode sans compte) : restaurants validés et menus seulement', async () => {
  await en(null, async () => {
    const restos = (await lignes(`select nom from public.restaurants order by nom`)).map((r) => r.nom);
    assert.deepEqual(restos, ['Brik Bab Souika', 'Dar Zitouna', 'El Kanoun']);   // pas Lella Béya (en attente)
    assert.equal((await lignes(`select id from public.plats`)).length, 13);
    assert.equal((await lignes(`select id from public.profiles`)).length, 0);
    assert.equal((await lignes(`select id from public.commandes`)).length, 0);
    assert.equal((await lignes(`select id from public.adresses`)).length, 0);
  });
});

test('US02 · personne ne peut se donner un rôle ou se valider soi-même', async () => {
  await en('amine', async () => {
    await assert.rejects(lignes(`update public.profiles set role = 'admin' where id = auth.uid()`), /administrateur/);
    // modifier son nom reste possible
    assert.equal(await nbModifiees(`update public.profiles set nom = 'Amine B.' where id = auth.uid()`), 1);
    // et le profil d'un autre est invisible donc non modifiable
    assert.equal(await nbModifiees(`update public.profiles set nom = 'X' where email = 'leila@mida.test'`), 0);
  });
  await en('lellabeya', async () => {
    const [r] = await lignes(`select etat from public.restaurants where responsable_id = auth.uid()`);
    assert.equal(r.etat, 'en_attente');   // il voit son restaurant en attente…
    await assert.rejects(lignes(`update public.restaurants set etat = 'actif' where responsable_id = auth.uid()`), /administrateur/);
  });
  await en('yassine', async () => {
    await assert.rejects(lignes(`update public.profiles set etat_compte = 'actif' where id = auth.uid()`), /administrateur/);
  });
});

test('US02 · inscription : rôle pris des métadonnées, jamais admin', async () => {
  await debut();
  try {
    await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
      ('f0000000-0000-4000-8000-000000000001', 'pirate@mida.test',  '{"role": "admin", "nom": "Pirate"}'),
      ('f0000000-0000-4000-8000-000000000002', 'nouveau@mida.test', '{"role": "responsable", "nom": "Nouveau resto"}'),
      ('f0000000-0000-4000-8000-000000000003', 'velo@mida.test',    '{"role": "livreur", "nom": "Livreur vélo"}')`);
    const p = await lignes(`select email, role::text, etat_compte::text from public.profiles
                            where id::text like 'f0000000%' order by email`);
    assert.deepEqual(p, [
      { email: 'nouveau@mida.test', role: 'responsable', etat_compte: 'en_attente' },
      { email: 'pirate@mida.test',  role: 'client',      etat_compte: 'actif' },
      { email: 'velo@mida.test',    role: 'livreur',     etat_compte: 'en_attente' },
    ]);
    const [l] = await lignes(`select count(*)::int as n from public.livreurs where id = 'f0000000-0000-4000-8000-000000000003'`);
    assert.equal(l.n, 1);
  } finally {
    await fin();
  }
});

test('US02 · un responsable inscrit son restaurant, toujours « en attente »', async () => {
  await debut();
  try {
    await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
      ('f0000000-0000-4000-8000-000000000009', 'resto9@mida.test', '{"role": "responsable", "nom": "R9"}')`);
    await db.query("select set_config('request.jwt.claim.sub', 'f0000000-0000-4000-8000-000000000009', true)");
    await db.exec('set local role authenticated');
    await db.exec(`insert into public.restaurants (responsable_id, nom, adresse, ville, etat)
                   values (auth.uid(), 'Chez R9', '1 rue', 'Tunis', 'actif')`);   // tente de s'auto-valider
    const [r] = await lignes(`select etat::text from public.restaurants where responsable_id = auth.uid()`);
    assert.equal(r.etat, 'en_attente');
    // un client ne peut pas créer de restaurant
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.amine]);
    await assert.rejects(lignes(`insert into public.restaurants (responsable_id, nom, adresse, ville)
                                 values (auth.uid(), 'Faux', '1 rue', 'Tunis')`), /row-level security/);
  } finally {
    await fin();
  }
});

test('US05 · restaurant en attente : visible de son responsable seulement, un seul par compte', async () => {
  await debut();
  try {
    await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
      ('f0000000-0000-4000-8000-000000000010', 'resto10@mida.test', '{"role": "responsable", "nom": "R10"}')`);
    await db.query("select set_config('request.jwt.claim.sub', 'f0000000-0000-4000-8000-000000000010', true)");
    await db.exec('set local role authenticated');
    await requete(`insert into public.restaurants (responsable_id, nom, adresse, ville)
                   values (auth.uid(), 'Chez R10', '2 rue', 'Sousse')`);
    // le responsable relit son restaurant en attente (écran « En attente de validation »)
    assert.deepEqual(await lignes(`select nom, etat::text from public.restaurants where responsable_id = auth.uid()`),
                     [{ nom: 'Chez R10', etat: 'en_attente' }]);
    // un seul restaurant par compte responsable
    await assert.rejects(lignes(`insert into public.restaurants (responsable_id, nom, adresse, ville)
                                 values (auth.uid(), 'Deuxième', '3 rue', 'Sousse')`), /unique|duplicate/i);
    // ni les visiteurs ni les clients ne le voient avant validation
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', '', true)"); // un visiteur n'a pas d'identifiant
    await db.exec('set local role anon');
    assert.deepEqual(await lignes(`select id from public.restaurants where nom = 'Chez R10'`), []);
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.amine]);
    await db.exec('set local role authenticated');
    assert.deepEqual(await lignes(`select id from public.restaurants where nom = 'Chez R10'`), []);
  } finally {
    await fin();
  }
});

test('US02 · livreurs : courses proposées visibles seulement par les livreurs validés', async () => {
  assert.deepEqual(await en('sami', numeros), [1040, 1042, 1044]);    // ses courses + la course proposée
  assert.deepEqual(await en('karim', numeros), [1044, 1046]);
  assert.deepEqual(await en('yassine', numeros), []);                 // compte pas encore validé
});

test('US02 · les commandes ne s\'écrivent pas directement depuis une application', async () => {
  await en('amine', async () => {
    await assert.rejects(lignes(`insert into public.commandes (client_id, restaurant_id, adresse_livraison, sous_total, frais_livraison, total)
      values (auth.uid(), '10000000-0000-4000-8000-000000000001', 'x', 1, 0, 1)`), /row-level security/);
    assert.equal(await nbModifiees(`update public.commandes set etat = 'livree' where numero = 1046`), 0);
    assert.equal(await nbModifiees(`update public.paiements set etat = 'paye'`), 0);
  });
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(`update public.commandes set etat = 'acceptee' where numero = 1045`), 0);
  });
});

test('US02 · profils visibles seulement entre personnes liées par une commande', async () => {
  const vus = async (u) => (await en(u, () => lignes(`select email from public.profiles order by email`))).map((r) => r.email);
  assert.deepEqual(await vus('amine'), ['amine@mida.test', 'babsouika@mida.test', 'kanoun@mida.test', 'karim@mida.test', 'sami@mida.test', 'zitouna@mida.test']);
  assert.deepEqual(await vus('zitouna'), ['amine@mida.test', 'leila@mida.test', 'sami@mida.test', 'youssef@mida.test', 'zitouna@mida.test']);
  assert.deepEqual(await vus('yassine'), ['yassine@mida.test']);
});

test('US02 · adresses et notifications privées', async () => {
  await en('amine', async () => {
    assert.equal((await lignes(`select id from public.adresses`)).length, 2);
    assert.equal(await nbModifiees(`update public.notifications set lue = true`), 1);
    await assert.rejects(lignes(`update public.notifications set message = 'modifié'`), /lue/);
  });
  await en('leila', async () => {
    assert.equal((await lignes(`select id from public.adresses`)).length, 1);
  });
});

test('US02 · avis : seulement sur sa propre commande livrée', async () => {
  await en('amine', async () => {
    // commande 1046 pas encore livrée
    await assert.rejects(lignes(`insert into public.avis (commande_id, client_id, restaurant_id, note)
      values ('60000000-0000-4000-8000-000000001046', auth.uid(), '10000000-0000-4000-8000-000000000002', 5)`), /row-level security/);
    // commande 1040 livrée : OK
    assert.equal(await nbModifiees(`insert into public.avis (commande_id, client_id, restaurant_id, note)
      values ('60000000-0000-4000-8000-000000001040', auth.uid(), '10000000-0000-4000-8000-000000000003', 4)`), 1);
  });
  await en('leila', async () => {
    await assert.rejects(lignes(`insert into public.avis (commande_id, client_id, restaurant_id, note)
      values ('60000000-0000-4000-8000-000000001042', auth.uid(), '10000000-0000-4000-8000-000000000001', 1)`), /row-level security/);
  });
});

test('US02 · l\'administrateur voit tout et valide les comptes', async () => {
  await en('admin', async () => {
    assert.deepEqual(await numeros(), [1040, 1042, 1043, 1044, 1045, 1046]);
    assert.equal(await nbModifiees(`update public.restaurants set etat = 'actif' where nom = 'Lella Béya'`), 1);
    assert.equal(await nbModifiees(`update public.profiles set etat_compte = 'actif' where email = 'yassine@mida.test'`), 1);
    assert.equal(await nbModifiees(`update public.parametres set frais_livraison = 3`), 1);
  });
  // un non-admin ne change pas les paramètres
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(`update public.parametres set frais_livraison = 0`), 0);
  });
});

test('US02 · le jeton de connexion contient le rôle', async () => {
  const [{ r }] = await lignes(`select public.custom_access_token_hook(
      jsonb_build_object('user_id', $1::text, 'claims', '{"sub": "x"}'::jsonb)) as r`, [ids.zitouna]);
  assert.equal(r.claims.user_role, 'responsable');
  assert.equal(r.claims.etat_compte, 'actif');
  // les applications ne peuvent pas l'appeler elles-mêmes
  await en('amine', async () => {
    await assert.rejects(lignes(`select public.custom_access_token_hook('{}'::jsonb)`), /permission denied/);
  });
});

test('US02 · les fonctions serveur (service_role) peuvent modifier les champs protégés', async () => {
  await debut();
  try {
    await db.exec('set local role service_role');
    assert.equal(await nbModifiees(`update public.profiles set etat_compte = 'actif' where email = 'yassine@mida.test'`), 1);
    assert.equal(await nbModifiees(`update public.restaurants set etat = 'actif' where nom = 'Lella Béya'`), 1);
    assert.equal(await nbModifiees(`update public.documents_livreur set etat = 'valide' where etat = 'en_attente'`), 3);
    // 3 du jeu de test + 3 créées par les déclencheurs d'US38/US43 (avis n° 1042, course n° 1044)
    assert.equal(await nbModifiees(`update public.notifications set message = 'texte serveur'`), 6);
  } finally {
    await fin();
  }
});

// =====================================================================
// US03 — stockage des images
// =====================================================================
const R_ZITOUNA = '10000000-0000-4000-8000-000000000001';
const R_KANOUN = '10000000-0000-4000-8000-000000000002';
const envoyer = (bucket, nom) =>
  requete(`insert into storage.objects (bucket_id, name, owner) values ($1, $2, auth.uid())`, [bucket, nom]);
const remplacer = (bucket, nom) =>
  nbModifiees(`update storage.objects set metadata = '{"v": 2}', updated_at = now()
               where bucket_id = $1 and name = $2`, [bucket, nom]);
const supprimer = (bucket, nom) =>
  nbModifiees(`delete from storage.objects where bucket_id = $1 and name = $2`, [bucket, nom]);
const RLS = /row-level security/;
// fichiers déjà présents avant chaque scénario
const FICHIERS_EXISTANTS = `insert into storage.objects (bucket_id, name) values
  ('restaurants', '${R_KANOUN}/logo.webp'),
  ('restaurants', '${R_ZITOUNA}/logo.webp')`;

test('US03 · les trois espaces de stockage sont configurés', async () => {
  const b = await lignes(`select id, public, file_size_limit::int as taille, allowed_mime_types as formats
                          from storage.buckets order by id`);
  assert.deepEqual(b.map((x) => [x.id, x.public, x.taille]), [
    ['avatars', true, 2097152],
    ['documents-livreurs', false, 10485760],
    ['restaurants', true, 5242880],
  ]);
  assert.ok(b.every((x) => x.formats.includes('image/webp')));
  assert.ok(b.find((x) => x.id === 'documents-livreurs').formats.includes('application/pdf'));
});

test('US03 · un restaurant envoie et remplace ses propres images', async () => {
  await en('zitouna', async () => {
    await envoyer('restaurants', `${R_ZITOUNA}/couverture.webp`);
    await envoyer('restaurants', `${R_ZITOUNA}/plats/40000000-0000-4000-8000-000000000001.webp`);
    assert.equal(await remplacer('restaurants', `${R_ZITOUNA}/logo.webp`), 1);
    // il retrouve ses fichiers (nécessaire pour remplacer un fichier existant)
    const [{ n }] = await lignes(`select count(*)::int as n from storage.objects where bucket_id = 'restaurants'`);
    assert.equal(n, 3);
  }, FICHIERS_EXISTANTS);
});

test('US03 · seul le propriétaire peut remplacer une image de restaurant', async () => {
  await en('zitouna', async () => {
    // pas d'envoi dans le dossier d'El Kanoun
    await assert.rejects(envoyer('restaurants', `${R_KANOUN}/logo2.webp`), RLS);
    // ni remplacement, ni suppression de son logo (aucune ligne touchée)
    assert.equal(await remplacer('restaurants', `${R_KANOUN}/logo.webp`), 0);
    assert.equal(await supprimer('restaurants', `${R_KANOUN}/logo.webp`), 0);
    // un chemin sans dossier de restaurant est refusé
    await assert.rejects(envoyer('restaurants', 'logo.webp'), RLS);
    await assert.rejects(envoyer('restaurants', 'pas-un-id/logo.webp'), RLS);
  }, FICHIERS_EXISTANTS);
  // un client et un visiteur ne peuvent rien envoyer
  await en('amine', async () => {
    await assert.rejects(envoyer('restaurants', `${R_ZITOUNA}/pirate.webp`), RLS);
    assert.equal(await remplacer('restaurants', `${R_ZITOUNA}/logo.webp`), 0);
  }, FICHIERS_EXISTANTS);
  await en(null, async () => {
    await assert.rejects(envoyer('restaurants', `${R_ZITOUNA}/pirate.webp`), RLS);
  });
  // l'administrateur peut intervenir sur toutes les images
  await en('admin', async () => {
    assert.equal(await remplacer('restaurants', `${R_KANOUN}/logo.webp`), 1);
  }, FICHIERS_EXISTANTS);
});

test('US03 · un restaurant bloqué ne gère plus ses images', async () => {
  await en('zitouna', async () => {
    await assert.rejects(envoyer('restaurants', `${R_ZITOUNA}/couverture.webp`), RLS);
  }, `update public.profiles set etat_compte = 'bloque' where email = 'zitouna@mida.test'`);
});

test('US03 · chacun gère uniquement sa photo de profil', async () => {
  await en('amine', async () => {
    await envoyer('avatars', `${ids.amine}/avatar.webp`);
    assert.equal(await remplacer('avatars', `${ids.amine}/avatar.webp`), 1);
    await assert.rejects(envoyer('avatars', `${ids.leila}/avatar.webp`), RLS);
  });
  await en('amine', async () => {
    assert.equal(await remplacer('avatars', `${ids.leila}/avatar.webp`), 0);
    assert.equal(await supprimer('avatars', `${ids.leila}/avatar.webp`), 0);
  }, `insert into storage.objects (bucket_id, name) values ('avatars', '${ids.leila}/avatar.webp')`);
});

test('US03 · documents des livreurs : privés et figés une fois validés', async () => {
  const docs = `insert into storage.objects (bucket_id, name) values
    ('documents-livreurs', '${ids.sami}/cin.pdf'),
    ('documents-livreurs', '${ids.yassine}/cin.pdf')`;
  // Yassine (en attente) remplace sa CIN encore en attente de validation
  await en('yassine', async () => {
    assert.equal(await remplacer('documents-livreurs', `${ids.yassine}/cin.pdf`), 1);
    await envoyer('documents-livreurs', `${ids.yassine}/photo.jpg`);
  }, docs);
  // Sami ne peut plus remplacer ni supprimer sa CIN validée, mais peut ajouter un document manquant
  await en('sami', async () => {
    assert.equal(await remplacer('documents-livreurs', `${ids.sami}/cin.pdf`), 0);
    assert.equal(await supprimer('documents-livreurs', `${ids.sami}/cin.pdf`), 0);
    await assert.rejects(envoyer('documents-livreurs', `${ids.sami}/cin.png`), RLS);
    // pas de contournement par un sous-dossier
    await assert.rejects(envoyer('documents-livreurs', `${ids.sami}/x/cin.pdf`), RLS);
    await envoyer('documents-livreurs', `${ids.sami}/carte_grise.pdf`);
  }, docs);
  // un autre livreur ne les voit pas, un client ne peut pas en envoyer
  await en('karim', async () => {
    const vus = await lignes(`select name from storage.objects where bucket_id = 'documents-livreurs'`);
    assert.deepEqual(vus, []);
  }, docs);
  await en('amine', async () => {
    await assert.rejects(envoyer('documents-livreurs', `${ids.amine}/cin.pdf`), RLS);
  });
  // l'administrateur les consulte tous
  await en('admin', async () => {
    const [{ n }] = await lignes(`select count(*)::int as n from storage.objects where bucket_id = 'documents-livreurs'`);
    assert.equal(n, 2);
  }, docs);
});

// =====================================================================
// US07 — profil du restaurant (informations, logo, horaires)
// =====================================================================
// Ce que fait l'espace restaurant : remplacer les 7 jours d'un coup.
const HORAIRES_7_JOURS = (restaurant) => `
  insert into public.horaires (restaurant_id, jour, ouverture, fermeture, ferme)
  select '${restaurant}', j, case when j = 1 then null else time '12:00' end,
         case when j = 1 then null else time '23:30' end, j = 1
  from generate_series(1, 7) as j
  on conflict (restaurant_id, jour) do update
    set ouverture = excluded.ouverture, fermeture = excluded.fermeture, ferme = excluded.ferme`;

test('US07 · un responsable modifie le profil et les horaires de son restaurant', async () => {
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(
      `update public.restaurants
       set nom = 'Dar Zitouna Marsa', adresse = '12 rue du Pacha, Tunis', telephone = '+216 71 555 010',
           description = 'Nouvelle carte', logo_url = 'https://exemple.test/logo.webp?v=2'
       where id = $1`, [R_ZITOUNA]), 1);
    await requete(HORAIRES_7_JOURS(R_ZITOUNA));
    const h = await lignes(`select jour, ferme, ouverture::text from public.horaires
                            where restaurant_id = $1 order by jour`, [R_ZITOUNA]);
    assert.equal(h.length, 7);                       // remplacés, pas doublés
    assert.deepEqual(h[0], { jour: 1, ferme: true, ouverture: null });
    assert.deepEqual(h[6], { jour: 7, ferme: false, ouverture: '12:00:00' });
    // l'état reste réservé à l'administrateur
    await assert.rejects(lignes(`update public.restaurants set etat = 'bloque' where id = $1`, [R_ZITOUNA]),
                         /Seul un administrateur/);
  });
});

test('US07 · les modifications sont visibles tout de suite par les visiteurs et les clients', async () => {
  const modification = `
    update public.restaurants set nom = 'Dar Zitouna Marsa' where id = '${R_ZITOUNA}';
    ${HORAIRES_7_JOURS(R_ZITOUNA)};`;
  for (const lecteur of [null, 'amine']) {
    await en(lecteur, async () => {
      assert.deepEqual(await lignes(`select nom from public.restaurants where id = $1`, [R_ZITOUNA]),
                       [{ nom: 'Dar Zitouna Marsa' }]);
      const [{ n }] = await lignes(`select count(*)::int as n from public.horaires
                                    where restaurant_id = $1 and (ferme or ouverture = '12:00')`, [R_ZITOUNA]);
      assert.equal(n, 7);
    }, modification);
  }
});

test('US07 · personne ne modifie le profil ou les horaires d\'un autre restaurant', async () => {
  for (const intrus of ['zitouna', 'amine']) {
    await en(intrus, async () => {
      assert.equal(await nbModifiees(`update public.restaurants set nom = 'Piraté' where id = $1`, [R_KANOUN]), 0);
      assert.equal(await nbModifiees(`update public.horaires set ferme = true where restaurant_id = $1`, [R_KANOUN]), 0);
      assert.equal(await nbModifiees(`delete from public.horaires where restaurant_id = $1`, [R_KANOUN]), 0);
      await assert.rejects(requete(HORAIRES_7_JOURS(R_KANOUN)), RLS);
    });
  }
  await en(null, async () => {
    assert.equal(await nbModifiees(`update public.restaurants set nom = 'Piraté' where id = $1`, [R_KANOUN]), 0);
    assert.equal(await nbModifiees(`update public.horaires set ferme = true where restaurant_id = $1`, [R_KANOUN]), 0);
  });
});

test('US07 · restaurant en attente : profil déjà modifiable, invisible des clients', async () => {
  let restaurant;
  await en('lellabeya', async () => {
    [{ id: restaurant }] = await lignes(`select id from public.restaurants where responsable_id = auth.uid()`);
    assert.equal(await nbModifiees(`update public.restaurants set description = 'Bientôt ouvert' where id = $1`, [restaurant]), 1);
    await requete(HORAIRES_7_JOURS(restaurant));
    const [{ n }] = await lignes(`select count(*)::int as n from public.horaires where restaurant_id = $1`, [restaurant]);
    assert.equal(n, 7);
  });
  await en(null, async () => {
    assert.deepEqual(await lignes(`select id from public.horaires where restaurant_id = $1`, [restaurant]), []);
  }, HORAIRES_7_JOURS(restaurant));
});

test('US07 · un responsable bloqué ne modifie plus son restaurant', async () => {
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(`update public.restaurants set nom = 'X' where id = $1`, [R_ZITOUNA]), 0);
    await assert.rejects(requete(HORAIRES_7_JOURS(R_ZITOUNA)), RLS);
  }, `update public.profiles set etat_compte = 'bloque' where email = 'zitouna@mida.test'`);
});

// =====================================================================
// US08 — ouvrir ou fermer son restaurant en un clic
// =====================================================================
const NOUVELLE_COMMANDE = (restaurant, etat = 'en_attente') => [
  `insert into public.commandes (client_id, restaurant_id, adresse_livraison, etat, sous_total, frais_livraison, total)
   values ($1, $2, '12, rue du Jasmin, La Marsa', '${etat}', 10, 2.5, 12.5)`, [ids.amine, restaurant]];

test('US08 · un responsable ferme et rouvre son restaurant, les clients le voient', async () => {
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(`update public.restaurants set ouvert = false where id = $1`, [R_ZITOUNA]), 1);
    assert.equal(await nbModifiees(`update public.restaurants set ouvert = true where id = $1`, [R_ZITOUNA]), 1);
    // pas l'interrupteur d'un autre restaurant
    assert.equal(await nbModifiees(`update public.restaurants set ouvert = false where id = $1`, [R_KANOUN]), 0);
  });
  for (const lecteur of [null, 'amine']) {
    await en(lecteur, async () => {
      assert.deepEqual(await lignes(`select ouvert from public.restaurants where id = $1`, [R_ZITOUNA]), [{ ouvert: false }]);
    }, `update public.restaurants set ouvert = false where id = '${R_ZITOUNA}'`);
  }
});

test('US08 · seul un restaurant validé peut être ouvert', async () => {
  await en('lellabeya', async () => {
    await assert.rejects(lignes(`update public.restaurants set ouvert = true where responsable_id = auth.uid()`),
                         /validé par Mida/);
    // ses autres informations restent modifiables
    assert.equal(await nbModifiees(`update public.restaurants set description = 'x' where responsable_id = auth.uid()`), 1);
  });
  // même une fonction serveur ne peut pas ouvrir un restaurant non validé : il reste fermé
  await debut();
  try {
    await db.exec('set local role service_role');
    await requete(`update public.restaurants set ouvert = true where nom = 'Lella Béya'`);
    assert.deepEqual(await lignes(`select ouvert from public.restaurants where nom = 'Lella Béya'`), [{ ouvert: false }]);
  } finally {
    await fin();
  }
});

test('US08 · bloquer un restaurant le ferme automatiquement', async () => {
  await en('admin', async () => {
    assert.equal(await nbModifiees(`update public.restaurants set etat = 'bloque' where id = $1`, [R_ZITOUNA]), 1);
    assert.deepEqual(await lignes(`select etat::text, ouvert from public.restaurants where id = $1`, [R_ZITOUNA]),
                     [{ etat: 'bloque', ouvert: false }]);
  });
});

test('US08 · un restaurant fermé n\'accepte plus de nouvelle commande', async () => {
  await debut();
  try {
    await db.exec('set local role service_role');           // comme la future fonction « passer commande »
    await requete(...NOUVELLE_COMMANDE(R_ZITOUNA));           // ouvert : acceptée
    await requete(`update public.restaurants set ouvert = false where id = $1`, [R_ZITOUNA]);
    await assert.rejects(requete(...NOUVELLE_COMMANDE(R_ZITOUNA)), /restaurant est fermé/);
    // un restaurant non validé non plus
    const [{ id: beya }] = await lignes(`select id from public.restaurants where nom = 'Lella Béya'`);
    await assert.rejects(requete(...NOUVELLE_COMMANDE(beya)), /restaurant est fermé/);
    // les commandes déjà passées continuent leur vie après la fermeture
    assert.equal(await nbModifiees(`update public.commandes set etat = 'acceptee', acceptee_le = now() where numero = 1045`), 1);
  } finally {
    await fin();
  }
});

// =====================================================================
// US09 — catégories du menu
// =====================================================================
const M_Z_COUSCOUS = '30000000-0000-4000-8000-000000000001';   // Dar Zitouna, contient des plats
const M_K_OJJA = '30000000-0000-4000-8000-000000000005';       // El Kanoun
const categoriesDe = async (restaurant) =>
  (await lignes(`select nom from public.categories_menu where restaurant_id = $1 order by ordre, nom`, [restaurant])).map((c) => c.nom);

test('US09 · un responsable crée, renomme et ordonne les catégories de son menu', async () => {
  await en('zitouna', async () => {
    const avant = await categoriesDe(R_ZITOUNA);
    await requete(`insert into public.categories_menu (restaurant_id, nom, ordre) values ($1, 'Boissons', 99)`, [R_ZITOUNA]);
    assert.deepEqual(await categoriesDe(R_ZITOUNA), [...avant, 'Boissons']);
    // deux catégories du même menu ne portent pas le même nom
    await assert.rejects(requete(`insert into public.categories_menu (restaurant_id, nom) values ($1, 'Boissons')`, [R_ZITOUNA]),
                         /unique|duplicate/i);
    assert.equal(await nbModifiees(`update public.categories_menu set nom = 'Boissons fraîches'
                                    where restaurant_id = $1 and nom = 'Boissons'`, [R_ZITOUNA]), 1);
    // nouvel ordre enregistré d'un coup (ce que fait l'espace restaurant) : « Boissons fraîches » en premier
    await requete(`insert into public.categories_menu (id, restaurant_id, nom, ordre)
                   select id, restaurant_id, nom, case when nom = 'Boissons fraîches' then 0 else ordre end
                   from public.categories_menu where restaurant_id = $1
                   on conflict (id) do update set ordre = excluded.ordre`, [R_ZITOUNA]);
    assert.deepEqual(await categoriesDe(R_ZITOUNA), ['Boissons fraîches', ...avant]);
  });
});

test('US09 · supprimer une catégorie : vide directement, avec ses plats par la fonction dédiée', async () => {
  await en('zitouna', async () => {
    // catégorie vide : suppression simple
    await requete(`insert into public.categories_menu (restaurant_id, nom) values ($1, 'Vide')`, [R_ZITOUNA]);
    assert.equal(await nbModifiees(`delete from public.categories_menu where restaurant_id = $1 and nom = 'Vide'`, [R_ZITOUNA]), 1);
    // catégorie avec des plats : la suppression simple est refusée…
    const [{ n: plats }] = await lignes(`select count(*)::int as n from public.plats where categorie_id = $1`, [M_Z_COUSCOUS]);
    assert.ok(plats > 0);
    await assert.rejects(lignes(`delete from public.categories_menu where id = $1`, [M_Z_COUSCOUS]), /foreign key/i);
    // … la fonction (appelée après confirmation) supprime les plats puis la catégorie
    const [{ supprimes }] = await lignes(`select public.supprimer_categorie_menu($1) as supprimes`, [M_Z_COUSCOUS]);
    assert.equal(supprimes, plats);
    assert.deepEqual(await lignes(`select id from public.categories_menu where id = $1`, [M_Z_COUSCOUS]), []);
    assert.deepEqual(await lignes(`select id from public.plats where categorie_id = $1`, [M_Z_COUSCOUS]), []);
  });
  // les commandes déjà passées gardent le nom et le prix des plats supprimés
  await debut();
  try {
    const [{ n: avant }] = await lignes(`select count(*)::int as n from public.lignes_commande`);
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.zitouna]);
    await db.exec('set local role authenticated');
    await requete(`select public.supprimer_categorie_menu($1)`, [M_Z_COUSCOUS]);
    await db.exec('reset role');
    const [{ n: apres, sans_plat }] = await lignes(`select count(*)::int as n, count(*) filter (where plat_id is null)::int as sans_plat
                                                    from public.lignes_commande`);
    assert.equal(apres, avant);
    assert.ok(sans_plat > 0);
  } finally {
    await fin();
  }
});

test('US09 · personne ne touche aux catégories d\'un autre restaurant', async () => {
  for (const intrus of ['zitouna', 'amine']) {
    await en(intrus, async () => {
      await assert.rejects(requete(`insert into public.categories_menu (restaurant_id, nom) values ($1, 'Pirate')`, [R_KANOUN]), RLS);
      assert.equal(await nbModifiees(`update public.categories_menu set nom = 'Pirate' where id = $1`, [M_K_OJJA]), 0);
      assert.equal(await nbModifiees(`delete from public.categories_menu where id = $1`, [M_K_OJJA]), 0);
      await assert.rejects(lignes(`select public.supprimer_categorie_menu($1)`, [M_K_OJJA]), /pas le droit/);
    });
  }
  // un visiteur ne peut pas appeler la fonction
  await en(null, async () => {
    await assert.rejects(lignes(`select public.supprimer_categorie_menu($1)`, [M_K_OJJA]), /permission denied/);
  });
  // rien n'a été supprimé
  const [{ n }] = await lignes(`select count(*)::int as n from public.categories_menu where id = $1`, [M_K_OJJA]);
  assert.equal(n, 1);
});

test('US09 · le menu est lu dans l\'ordre choisi ; celui d\'un restaurant en attente reste privé', async () => {
  for (const lecteur of [null, 'amine']) {
    await en(lecteur, async () => {
      assert.deepEqual((await categoriesDe(R_ZITOUNA))[0], 'Nouveautés');
      assert.deepEqual(await lignes(`select c.id from public.categories_menu c
                                     join public.restaurants r on r.id = c.restaurant_id where r.nom = 'Lella Béya'`), []);
    }, `insert into public.categories_menu (restaurant_id, nom, ordre) values ('${R_ZITOUNA}', 'Nouveautés', -1);
        insert into public.categories_menu (restaurant_id, nom)
        select id, 'En préparation' from public.restaurants where nom = 'Lella Béya';`);
  }
  // le responsable en attente prépare déjà son menu
  await en('lellabeya', async () => {
    await requete(`insert into public.categories_menu (restaurant_id, nom)
                   select id, 'Poissons du jour' from public.restaurants where responsable_id = auth.uid()`);
    const [{ n }] = await lignes(`select count(*)::int as n from public.categories_menu c
                                  join public.restaurants r on r.id = c.restaurant_id where r.responsable_id = auth.uid()`);
    assert.ok(n >= 1);
  });
});

// =====================================================================
// US10 — plats du menu
// =====================================================================
const M_Z_TAJINES = '30000000-0000-4000-8000-000000000002';   // Dar Zitouna
const NOUVEAU_PLAT = `insert into public.plats (id, restaurant_id, categorie_id, nom, description, prix)
  values ('41000000-0000-4000-8000-000000000001', $1, $2, 'Tajine malsouka', 'Poulet, oeufs, fromage', $3)`;

test('US10 · un responsable ajoute, modifie et supprime un plat de son menu', async () => {
  await en('zitouna', async () => {
    await requete(NOUVEAU_PLAT, [R_ZITOUNA, M_Z_TAJINES, 14.5]);
    assert.equal(await nbModifiees(`update public.plats set prix = 15.250, nom = 'Tajine malsouka maison',
                                    image_url = 'https://exemple.test/p.webp?v=1'
                                    where id = '41000000-0000-4000-8000-000000000001'`), 1);
    const [p] = await lignes(`select nom, prix::text, disponible from public.plats where id = '41000000-0000-4000-8000-000000000001'`);
    assert.deepEqual(p, { nom: 'Tajine malsouka maison', prix: '15.250', disponible: true });
    assert.equal(await nbModifiees(`delete from public.plats where id = '41000000-0000-4000-8000-000000000001'`), 1);
  });
});

test('US10 · le prix doit être un nombre positif', async () => {
  await en('zitouna', async () => {
    for (const prix of [0, -16]) {
      await assert.rejects(requete(NOUVEAU_PLAT, [R_ZITOUNA, M_Z_TAJINES, prix]), /check/i);
    }
    await assert.rejects(lignes(`update public.plats set prix = -1 where restaurant_id = $1`, [R_ZITOUNA]), /check/i);
  });
});

test('US10 · un plat est rangé dans une catégorie de son propre restaurant', async () => {
  await en('zitouna', async () => {
    // catégorie d'El Kanoun : refusée par la clé étrangère composée
    await assert.rejects(requete(NOUVEAU_PLAT, [R_ZITOUNA, M_K_OJJA, 10]), /foreign key/i);
    // ni dans le menu d'un autre restaurant
    await assert.rejects(requete(NOUVEAU_PLAT, [R_KANOUN, M_K_OJJA, 10]), RLS);
    assert.equal(await nbModifiees(`update public.plats set prix = 1 where restaurant_id = $1`, [R_KANOUN]), 0);
    assert.equal(await nbModifiees(`delete from public.plats where restaurant_id = $1`, [R_KANOUN]), 0);
  });
});

test('US10 · le plat apparaît dans le menu côté client (restaurant validé seulement)', async () => {
  const ajout = `insert into public.plats (restaurant_id, categorie_id, nom, prix)
                 values ('${R_ZITOUNA}', '${M_Z_TAJINES}', 'Tajine malsouka', 14.5);
                 insert into public.categories_menu (id, restaurant_id, nom)
                 select '31000000-0000-4000-8000-000000000001', id, 'Poissons' from public.restaurants where nom = 'Lella Béya';
                 insert into public.plats (restaurant_id, categorie_id, nom, prix)
                 select id, '31000000-0000-4000-8000-000000000001', 'Loup grillé', 30 from public.restaurants where nom = 'Lella Béya';`;
  for (const lecteur of [null, 'amine']) {
    await en(lecteur, async () => {
      // le menu tel que l'appli client le lira : catégories dans l'ordre, plats avec leur prix
      const menu = await lignes(`select c.nom as categorie, p.nom, p.prix::text from public.plats p
                                 join public.categories_menu c on c.id = p.categorie_id
                                 where p.restaurant_id = $1 and p.nom = 'Tajine malsouka'`, [R_ZITOUNA]);
      assert.deepEqual(menu, [{ categorie: 'Tajines', nom: 'Tajine malsouka', prix: '14.500' }]);
      assert.deepEqual(await lignes(`select id from public.plats where nom = 'Loup grillé'`), []);
    }, ajout);
  }
});

test('US10 · la photo d\'un plat va dans le dossier de son restaurant', async () => {
  await en('zitouna', async () => {
    await envoyer('restaurants', `${R_ZITOUNA}/plats/41000000-0000-4000-8000-000000000001.webp`);
    await assert.rejects(envoyer('restaurants', `${R_KANOUN}/plats/41000000-0000-4000-8000-000000000001.webp`), RLS);
  });
});

// =====================================================================
// US11 — plat momentanément indisponible
// =====================================================================
const P_COUS_POISSON = '40000000-0000-4000-8000-000000000003';   // Dar Zitouna, indisponible dans le seed
const P_THE = '40000000-0000-4000-8000-000000000007';            // Dar Zitouna, disponible
const P_OJJA_MERGUEZ = '40000000-0000-4000-8000-000000000008';   // El Kanoun
const C_1040 = '60000000-0000-4000-8000-000000001040';           // livrée
const C_1045 = '60000000-0000-4000-8000-000000001045';           // en attente
const NOUVELLE_LIGNE = (commande, plat, nom) => [
  `insert into public.lignes_commande (commande_id, plat_id, nom_plat, quantite, prix_unitaire)
   values ($1, $2, $3, 1, 10)`, [commande, plat, nom]];

test('US11 · un responsable rend un plat indisponible puis le réactive, les clients le voient', async () => {
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(`update public.plats set disponible = false where id = $1`, [P_THE]), 1);
    assert.equal(await nbModifiees(`update public.plats set disponible = true where id = $1`, [P_COUS_POISSON]), 1);
    // pas les plats d'un autre restaurant
    assert.equal(await nbModifiees(`update public.plats set disponible = false where id = $1`, [P_OJJA_MERGUEZ]), 0);
  });
  // le plat indisponible reste dans le menu côté client, marqué comme tel
  for (const lecteur of [null, 'amine']) {
    await en(lecteur, async () => {
      assert.deepEqual(await lignes(`select nom, disponible from public.plats where id = $1`, [P_THE]),
                       [{ nom: 'Thé à la menthe', disponible: false }]);
    }, `update public.plats set disponible = false where id = '${P_THE}'`);
  }
});

test('US11 · un plat indisponible ne peut pas être commandé', async () => {
  await debut();
  try {
    await db.exec('set local role service_role');           // comme la future fonction « passer commande »
    await requete(...NOUVELLE_LIGNE(C_1045, P_THE, 'Thé à la menthe'));   // disponible : acceptée
    await assert.rejects(requete(...NOUVELLE_LIGNE(C_1045, P_COUS_POISSON, 'Couscous au poisson')),
                         /« Couscous au poisson » est indisponible/);
    // réactivé en un clic : il peut de nouveau être commandé
    await requete(`update public.plats set disponible = true where id = $1`, [P_COUS_POISSON]);
    await requete(...NOUVELLE_LIGNE(C_1045, P_COUS_POISSON, 'Couscous au poisson'));
    // l'historique n'est pas concerné : un plat devenu indisponible reste dans les anciennes commandes
    await requete(`update public.plats set disponible = false where id = $1`, [P_THE]);
    await requete(...NOUVELLE_LIGNE(C_1040, P_THE, 'Thé à la menthe'));
    assert.equal((await lignes(`select count(*)::int as n from public.lignes_commande where plat_id = $1`, [P_THE]))[0].n, 3);
  } finally {
    await fin();
  }
});

// =====================================================================
// US12 — nouvelles commandes en temps réel
// =====================================================================
test('US12 · les commandes (et, depuis US27, les courses) sont diffusées en temps réel', async () => {
  const tables = await lignes(`select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1`);
  assert.deepEqual(tables, [{ tablename: 'commandes' }, { tablename: 'livraisons' }]);
});

test('US12 · le restaurant lit le détail de ses commandes : plats, paiement, nom du client', async () => {
  // la requête de l'espace restaurant (commandes en cours, avec leur détail)
  const detail = `select c.numero, p.nom as client, pa.mode::text as paiement,
                         string_agg(l.quantite || ' × ' || l.nom_plat, ', ' order by l.nom_plat) as plats,
                         max(l.remarque) as remarque
                  from public.commandes c
                  join public.profiles p on p.id = c.client_id
                  left join public.paiements pa on pa.commande_id = c.id
                  join public.lignes_commande l on l.commande_id = c.id
                  where c.numero = $1
                  group by c.numero, p.nom, pa.mode`;
  await en('zitouna', async () => {
    const [c] = await lignes(detail, [1045]);
    assert.equal(c.plats, '1 × Couscous à l\'agneau, 2 × Thé à la menthe');
    assert.equal(c.paiement, 'especes');
    assert.equal(c.remarque, 'Piquant : moyen');
    assert.ok(c.client, 'le nom du client est visible du restaurant');
    // pas les commandes d'un autre restaurant (1046 : El Kanoun)
    assert.deepEqual(await lignes(detail, [1046]), []);
  });
  // ni celles des autres clients
  await en('amine', async () => {
    assert.deepEqual(await lignes(detail, [1045]), []);
  });
});

// =====================================================================
// US13 — accepter ou refuser une commande
// =====================================================================
const C_1043 = '60000000-0000-4000-8000-000000001043';           // refusée (El Kanoun)
const C_1046 = '60000000-0000-4000-8000-000000001046';           // en livraison (El Kanoun)
const C_TEST = '61000000-0000-4000-8000-000000000001';
// commande en attente payée par carte (Amine chez Dar Zitouna)
const COMMANDE_CARTE = `
  insert into public.commandes (id, numero, client_id, restaurant_id, adresse_livraison, etat, sous_total, frais_livraison, total)
  values ('${C_TEST}', 1100, '${'c0000000-0000-4000-8000-000000000001'}', '${'10000000-0000-4000-8000-000000000001'}',
          '12, rue du Jasmin, La Marsa', 'en_attente', 20, 2.5, 22.5);
  insert into public.paiements (commande_id, mode, montant, etat, reference_passerelle, paye_le)
  values ('${C_TEST}', 'carte', 22.5, 'paye', 'pi_test_1100', now());`;
const etatDe = async (id) => (await lignes(`select etat::text, motif_refus from public.commandes where id = $1`, [id]))[0];

test('US13 · le responsable accepte une commande en attente, le client est prévenu', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    const [c] = await lignes(`select etat::text, acceptee_le is not null as datee from public.commandes where id = $1`, [C_1045]);
    assert.deepEqual(c, { etat: 'acceptee', datee: true });
    // une seule décision : ni réaccepter, ni refuser ensuite
    await assert.rejects(requete(`select public.accepter_commande($1)`, [C_1045]), /n° 1045 a déjà été traitée/);
    await assert.rejects(requete(`select public.refuser_commande($1, 'Trop tard')`, [C_1045]), /déjà été traitée/);
    // la notification du client est créée, mais le responsable ne la lit pas
    assert.deepEqual(await lignes(`select id from public.notifications where commande_id = $1 and titre = 'Commande acceptée'`, [C_1045]), []);
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.youssef]);
    await db.exec('set local role authenticated');
    const notifs = await lignes(`select titre, message from public.notifications where commande_id = $1 and titre like 'Commande %'`, [C_1045]);
    assert.equal(notifs.length, 1);
    assert.equal(notifs[0].titre, 'Commande acceptée');
    assert.match(notifs[0].message, /^Dar Zitouna a accepté votre commande n° 1045/);
  });
});

test('US13 · refus : motif obligatoire, client prévenu avec le motif', async () => {
  await en('zitouna', async () => {
    for (const motif of [null, '', '   ']) {
      await assert.rejects(requete(`select public.refuser_commande($1, $2)`, [C_1045, motif]), /motif du refus est obligatoire/);
    }
    assert.equal((await etatDe(C_1045)).etat, 'en_attente');
    await requete(`select public.refuser_commande($1, $2)`, [C_1045, '  Un plat est épuisé — Plus de couscous ce soir  ']);
    assert.deepEqual(await etatDe(C_1045), { etat: 'refusee', motif_refus: 'Un plat est épuisé — Plus de couscous ce soir' });
    // paiement en espèces : rien à rembourser
    assert.deepEqual(await lignes(`select etat::text from public.paiements where commande_id = $1`, [C_1045]), [{ etat: 'en_attente' }]);
    await db.exec('reset role');
    const [n] = await lignes(`select destinataire_id, titre, message from public.notifications
                              where commande_id = $1 and titre = 'Commande refusée'`, [C_1045]);
    assert.equal(n.destinataire_id, ids.youssef);
    assert.equal(n.titre, 'Commande refusée');
    assert.equal(n.message, 'Dar Zitouna ne peut pas préparer votre commande n° 1045. Motif : Un plat est épuisé — Plus de couscous ce soir.');
  });
});

test('US13 · refus d\'une commande payée par carte : le paiement est remboursé', async () => {
  await en('zitouna', async () => {
    await requete(`select public.refuser_commande($1, 'Le restaurant ferme bientôt')`, [C_TEST]);
    assert.deepEqual(await lignes(`select etat::text from public.paiements where commande_id = $1`, [C_TEST]), [{ etat: 'rembourse' }]);
    await db.exec('reset role');
    const [n] = await lignes(`select message from public.notifications where commande_id = $1 and titre = 'Commande refusée'`, [C_TEST]);
    assert.match(n.message, /Vous allez être remboursé de 22,500 DT\.$/);
  }, COMMANDE_CARTE);
});

test('US13 · seul le restaurant de la commande décide, et seulement tant qu\'elle est en attente', async () => {
  await en('zitouna', async () => {
    // commandes d'El Kanoun : refusées, quel que soit leur état
    for (const id of [C_1043, C_1046]) {
      await assert.rejects(requete(`select public.accepter_commande($1)`, [id]), /ne concerne pas votre restaurant/);
    }
    // commande inconnue
    await assert.rejects(requete(`select public.accepter_commande($1)`, ['61000000-0000-4000-8000-0000000000ff']), /introuvable/);
    // l'état ne se modifie toujours pas directement
    assert.equal(await nbModifiees(`update public.commandes set etat = 'acceptee' where id = $1`, [C_1045]), 0);
  });
  await en('kanoun', async () => {
    await assert.rejects(requete(`select public.accepter_commande($1)`, [C_1046]), /n° 1046 a déjà été traitée/);
    await assert.rejects(requete(`select public.refuser_commande($1, 'x')`, [C_1043]), /déjà été traitée/);
  });
  // ni le client, ni un visiteur
  await en('youssef', async () => {
    await assert.rejects(requete(`select public.accepter_commande($1)`, [C_1045]), /ne concerne pas votre restaurant/);
  });
  await en(null, async () => {
    await assert.rejects(requete(`select public.accepter_commande($1)`, [C_1045]), /permission denied/);
  });
  assert.equal((await etatDe(C_1045)).etat, 'en_attente');
});

// =====================================================================
// US14 — en préparation, puis prête
// =====================================================================
const C_1044 = '60000000-0000-4000-8000-000000001044';           // en préparation (Dar Zitouna, cliente Leïla)
const avancer = (id, etat) => requete(`select public.avancer_commande($1, $2)`, [id, etat]);

test('US14 · acceptée → en préparation → prête, le client est prévenu à chaque étape', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await avancer(C_1045, 'en_preparation');
    assert.equal((await etatDe(C_1045)).etat, 'en_preparation');
    await avancer(C_1045, 'prete');
    const [c] = await lignes(`select etat::text, prete_le is not null as datee from public.commandes where id = $1`, [C_1045]);
    assert.deepEqual(c, { etat: 'prete', datee: true });
    await db.exec('reset role');
    const notifs = await lignes(`select titre, message from public.notifications
                                 where commande_id = $1 and destinataire_id = $2 order by created_at, titre`, [C_1045, ids.youssef]);
    assert.deepEqual(notifs.map((n) => n.titre).sort(), ['Commande acceptée', 'Commande en préparation', 'Commande prête']);
    assert.ok(notifs.some((n) => n.message === 'Votre commande n° 1045 est prête chez Dar Zitouna : elle va bientôt partir en livraison.'));
  });
});

test('US14 · les états se suivent dans l\'ordre : pas de saut, pas de retour en arrière', async () => {
  await en('zitouna', async () => {
    // en attente : il faut d'abord l'accepter
    await assert.rejects(avancer(C_1045, 'en_preparation'), /ne peut pas passer à « en préparation »/);
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    // acceptée : pas directement « prête »
    await assert.rejects(avancer(C_1045, 'prete'), /ne peut pas passer à « prête »/);
    await avancer(C_1045, 'en_preparation');
    // double clic : déjà fait
    await assert.rejects(avancer(C_1045, 'en_preparation'), /n° 1045 est déjà en préparation/);
    await avancer(C_1045, 'prete');
    await assert.rejects(avancer(C_1045, 'prete'), /déjà prête/);
    // retour en arrière impossible
    await assert.rejects(avancer(C_1045, 'en_preparation'), /ne peut pas passer/);
    // états réservés au livreur, à l'administrateur ou aux autres fonctions
    for (const etat of ['en_livraison', 'livree', 'acceptee', 'en_attente', 'refusee', 'annulee']) {
      await assert.rejects(avancer(C_1045, etat), /qu'à « en préparation » ou « prête »/);
    }
    assert.equal((await etatDe(C_1045)).etat, 'prete');
  });
});

test('US14 · seul le restaurant de la commande la fait avancer', async () => {
  await en('kanoun', async () => {
    await assert.rejects(avancer(C_1044, 'prete'), /ne concerne pas votre restaurant/);
  });
  await en('leila', async () => {
    await assert.rejects(avancer(C_1044, 'prete'), /ne concerne pas votre restaurant/);
  });
  await en(null, async () => {
    await assert.rejects(avancer(C_1044, 'prete'), /permission denied/);
  });
  await en('zitouna', async () => {
    await avancer(C_1044, 'prete');                      // la sienne : acceptée
    assert.equal((await etatDe(C_1044)).etat, 'prete');
  });
});

// =====================================================================
// US15 — catalogue de l'appli client
// =====================================================================
test('US15 · le catalogue : restaurants validés seulement, avec leur note et leur catégorie', async () => {
  const ajout = `insert into public.avis (commande_id, client_id, restaurant_id, note)
                 values ('${C_1044}', '${'c0000000-0000-4000-8000-000000000002'}', '${R_ZITOUNA}', 4)`;
  for (const lecteur of [null, 'amine']) {
    await en(lecteur, async () => {
      // la requête de l'appli : restaurants validés, catégorie, note moyenne
      const restaurants = (await lignes(`select r.nom, k.nom as categorie, r.ouvert, n.note::text, n.nb_avis
                                         from public.restaurants r
                                         left join public.categories_restaurant k on k.id = r.categorie_id
                                         left join public.notes_restaurants n on n.restaurant_id = r.id
                                         where r.etat = 'actif' order by r.nom`));
      assert.ok(!restaurants.some((r) => r.nom === 'Lella Béya'), 'restaurant en attente : invisible');
      const zitouna = restaurants.find((r) => r.nom === 'Dar Zitouna');
      assert.deepEqual({ note: zitouna.note, nb: zitouna.nb_avis }, { note: '4.5', nb: 2 });
      // sans avis : pas de note
      assert.equal(restaurants.find((r) => r.nom === 'El Kanoun').note, null);
      // les catégories servent au filtre (US16)
      assert.ok((await lignes(`select nom from public.categories_restaurant`)).length > 0);
    }, ajout);
  }
});

// =====================================================================
// US19 — passer commande (espèces)
// =====================================================================
const P_AGNEAU = '40000000-0000-4000-8000-000000000001';         // Dar Zitouna, 18 DT
const passer = (lignesPanier, adresse = '12, rue du Jasmin, La Marsa', restaurant = R_ZITOUNA, remarque = null) =>
  requete(`select public.passer_commande($1, $2::jsonb, $3, $4) as r`, [restaurant, JSON.stringify(lignesPanier), adresse, remarque]);

test('US19 · le client passe commande : montants calculés par le serveur, restaurant prévenu', async () => {
  await en('amine', async () => {
    const { rows: [{ r }] } = await passer(
      [{ plat_id: P_AGNEAU, quantite: 2, remarque: ' Bien piquant ' }, { plat_id: P_THE, quantite: 3, prix: 0.001 }],
      ' 12, rue du Jasmin, La Marsa ', R_ZITOUNA, 'Sonner deux fois');
    // 2 × 18 + 3 × 2,5 = 43,500 ; frais 2,500 (paramètres) ; le « prix » envoyé par l'appli est ignoré
    assert.deepEqual([r.sous_total, r.frais_livraison, r.total].map(Number), [43.5, 2.5, 46]);
    assert.ok(r.numero > 1046);
    const [c] = await lignes(`select etat::text, adresse_livraison, remarque, client_id from public.commandes where id = $1`, [r.id]);
    assert.deepEqual(c, { etat: 'en_attente', adresse_livraison: '12, rue du Jasmin, La Marsa', remarque: 'Sonner deux fois', client_id: ids.amine });
    const detail = await lignes(`select nom_plat, quantite, prix_unitaire::text, remarque from public.lignes_commande
                                 where commande_id = $1 order by nom_plat`, [r.id]);
    assert.deepEqual(detail, [
      { nom_plat: 'Couscous à l\'agneau', quantite: 2, prix_unitaire: '18.000', remarque: 'Bien piquant' },
      { nom_plat: 'Thé à la menthe', quantite: 3, prix_unitaire: '2.500', remarque: null },
    ]);
    assert.deepEqual(await lignes(`select mode::text, montant::text, etat::text from public.paiements where commande_id = $1`, [r.id]),
                     [{ mode: 'especes', montant: '46.000', etat: 'en_attente' }]);
    // le restaurant la voit, et reçoit une notification
    await db.exec('reset role');
    const [n] = await lignes(`select destinataire_id, titre from public.notifications where commande_id = $1`, [r.id]);
    assert.deepEqual(n, { destinataire_id: ids.zitouna, titre: 'Nouvelle commande' });
  });
});

test('US19 · refus : adresse, panier vide, quantités, plat indisponible ou d\'un autre restaurant, restaurant fermé', async () => {
  await en('amine', async () => {
    const ok = [{ plat_id: P_AGNEAU, quantite: 1 }];
    await assert.rejects(passer(ok, '   '), /adresse de livraison est obligatoire/);
    await assert.rejects(passer([]), /panier est vide/);
    await assert.rejects(passer({ plat_id: P_AGNEAU }), /panier est vide/);
    for (const quantite of [0, 21, -1, 'deux', 1.5]) {
      await assert.rejects(passer([{ plat_id: P_AGNEAU, quantite }]), /Quantité invalide/);
    }
    await assert.rejects(passer([{ plat_id: P_AGNEAU, quantite: 1 }, { plat_id: P_AGNEAU, quantite: 2 }]), /apparaît deux fois/);
    await assert.rejects(passer([{ plat_id: P_COUS_POISSON, quantite: 1 }]), /« Couscous au poisson » est indisponible/);
    await assert.rejects(passer([{ plat_id: P_OJJA_MERGUEZ, quantite: 1 }]), /n'est plus au menu de ce restaurant/);
    await assert.rejects(passer([{ plat_id: 'pas-un-uuid', quantite: 1 }]), /n'est plus au menu/);
    assert.equal((await lignes(`select count(*)::int as n from public.commandes where client_id = $1`, [ids.amine]))[0].n, 3);
  });
  // restaurant fermé : refusé par le déclencheur d'US08
  await en('amine', async () => {
    await assert.rejects(passer([{ plat_id: P_AGNEAU, quantite: 1 }]), /restaurant est fermé/);
  }, `update public.restaurants set ouvert = false where id = '${R_ZITOUNA}'`);
});

test('US19 · seul un compte client passe commande ; jamais directement dans la table', async () => {
  for (const qui of ['zitouna', 'sami']) {
    await en(qui, async () => {
      await assert.rejects(passer([{ plat_id: P_AGNEAU, quantite: 1 }]), /Seul un compte client/);
    });
  }
  await en(null, async () => {
    await assert.rejects(passer([{ plat_id: P_AGNEAU, quantite: 1 }]), /permission denied/);
  });
  await en('amine', async () => {
    await assert.rejects(lignes(`insert into public.commandes (client_id, restaurant_id, adresse_livraison, sous_total, frais_livraison, total)
                                 values ($1, $2, 'x', 1, 0, 1)`, [ids.amine, R_ZITOUNA]), /row-level security|permission denied/);
  });
  // compte bloqué
  await en('amine', async () => {
    await assert.rejects(passer([{ plat_id: P_AGNEAU, quantite: 1 }]), /compte est bloqué/);
  }, `update public.profiles set etat_compte = 'bloque' where email = 'amine@mida.test'`);
});

// =====================================================================
// US21 — annuler sa commande tant qu'elle n'est pas acceptée
// =====================================================================
const annuler = (id) => requete(`select public.annuler_commande($1)`, [id]);

test('US21 · le client annule sa commande en attente, le restaurant est prévenu', async () => {
  await en('youssef', async () => {
    await annuler(C_1045);
    const [c] = await lignes(`select etat::text, annulee_le is not null as datee from public.commandes where id = $1`, [C_1045]);
    assert.deepEqual(c, { etat: 'annulee', datee: true });
    await assert.rejects(annuler(C_1045), /n° 1045 est déjà annulée/);
    // le restaurant ne peut plus l'accepter
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.zitouna]);
    await db.exec('set local role authenticated');
    assert.deepEqual(await lignes(`select etat::text from public.commandes where id = $1`, [C_1045]), [{ etat: 'annulee' }]);
    await assert.rejects(requete(`select public.accepter_commande($1)`, [C_1045]), /déjà été traitée/);
    const [n] = await lignes(`select titre, message from public.notifications where commande_id = $1 and titre = 'Commande annulée'`, [C_1045]);
    assert.equal(n.message, 'Le client a annulé la commande n° 1045 avant son acceptation.');
  });
});

test('US21 · annulation impossible une fois acceptée, et seulement par son client', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.youssef]);
    await db.exec('set local role authenticated');
    await assert.rejects(annuler(C_1045), /ne peut plus être annulée : le restaurant l'a déjà acceptée/);
    assert.equal((await etatDe(C_1045)).etat, 'acceptee');
  });
  for (const qui of ['amine', 'zitouna']) {
    await en(qui, async () => {
      await assert.rejects(annuler(C_1045), /Commande introuvable/);
    });
  }
  await en(null, async () => {
    await assert.rejects(annuler(C_1045), /permission denied/);
  });
  await en('leila', async () => {
    // sa commande 1043 a été refusée par El Kanoun : plus rien à annuler
    await assert.rejects(annuler('60000000-0000-4000-8000-000000001043'), /n° 1043 a déjà été refusée par le restaurant/);
  });
});

test('US21 · une commande payée par carte et annulée est remboursée', async () => {
  await en('amine', async () => {
    await annuler(C_TEST);
    assert.deepEqual(await lignes(`select etat::text from public.paiements where commande_id = $1`, [C_TEST]), [{ etat: 'rembourse' }]);
  }, COMMANDE_CARTE);
});

// =====================================================================
// US25 à US28 — livreurs : inscription, disponibilité, courses
// =====================================================================
const courseDe = async (commande) =>
  (await db.query(`select id from public.livraisons where commande_id = $1`, [commande])).rows[0]?.id;
const L_1044 = await courseDe(C_1044);                           // proposée, sans livreur
const L_1046 = await courseDe(C_1046);                           // récupérée par Karim
/** Change d'utilisateur sans quitter la transaction de `en`. */
async function devenir(utilisateur) {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids[utilisateur]]);
  await db.exec('set local role authenticated');
}
const accepterCourse = (id) => requete(`select public.accepter_course($1)`, [id]);
const recupererCourse = (id) => requete(`select public.recuperer_course($1)`, [id]);
const livrerCourse = (id) => requete(`select public.livrer_course($1)`, [id]);
const disponible = (oui) => requete(`update public.livreurs set disponible = $1 where id = auth.uid()`, [oui]);

test('US25 · un livreur s\'inscrit, complète son véhicule et dépose ses documents : compte en attente', async () => {
  const id = 'f0000000-0000-4000-8000-000000000025';
  await en(null, async () => {
    await db.exec('reset role');
    await db.exec(`insert into auth.users (id, email, raw_user_meta_data) values
      ('${id}', 'nouveau.livreur@mida.test', '{"role": "livreur", "nom": "Nouveau Livreur", "telephone": "+216 50 111 222"}')`);
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [id]);
    await db.exec('set local role authenticated');
    assert.equal(await nbModifiees(`update public.livreurs set type_vehicule = 'moto', immatriculation = '210 TU 4521'
                                    where id = auth.uid()`), 1);
    await requete(`insert into storage.objects (bucket_id, name) values ('documents-livreurs', $1)`, [`${id}/cin.jpg`]);
    // même s'il prétend le contraire, le document attend la validation
    await requete(`insert into public.documents_livreur (livreur_id, type, fichier_url, etat)
                   values (auth.uid(), 'cin', $1, 'valide')`, [`${id}/cin.jpg`]);
    const [p] = await lignes(`select p.role::text, p.etat_compte::text, l.type_vehicule::text, d.etat::text as doc
                              from public.profiles p join public.livreurs l on l.id = p.id
                              join public.documents_livreur d on d.livreur_id = p.id where p.id = auth.uid()`);
    assert.deepEqual(p, { role: 'livreur', etat_compte: 'en_attente', type_vehicule: 'moto', doc: 'en_attente' });
    // pas encore validé : il ne peut ni se mettre disponible, ni voir de course
    await assert.rejects(disponible(true), /doit être validé par Mida/);
    assert.deepEqual(await numeros(), []);
  });
});

test('US26 · un livreur indisponible ne reçoit aucune proposition ; l\'état est enregistré', async () => {
  await en('sami', async () => {
    assert.deepEqual(await numeros(), [1040, 1042, 1044]);
    await disponible(false);
    assert.deepEqual(await numeros(), [1040, 1042]);                // ses anciennes courses seulement
    assert.deepEqual(await lignes(`select disponible from public.livreurs where id = auth.uid()`), [{ disponible: false }]);
    await assert.rejects(accepterCourse(L_1044), /Mettez-vous disponible/);
    await disponible(true);
    assert.deepEqual(await numeros(), [1040, 1042, 1044]);
  });
});

test('US26 · un livreur bloqué devient indisponible et ne peut plus se remettre disponible', async () => {
  await en('admin', async () => {
    await requete(`update public.profiles set etat_compte = 'bloque' where id = $1`, [ids.sami]);
    await devenir('sami');
    assert.deepEqual(await lignes(`select disponible from public.livreurs where id = auth.uid()`), [{ disponible: false }]);
    await assert.rejects(disponible(true), /doit être validé par Mida/);
  });
});

test('US27 · la course est proposée dès que le restaurant accepte la commande', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    assert.deepEqual(await lignes(`select etat::text, livreur_id, gain_livreur::text from public.livraisons where commande_id = $1`, [C_1045]),
      [{ etat: 'proposee', livreur_id: null, gain_livreur: '2.000' }]);
    await devenir('sami');
    assert.deepEqual(await numeros(), [1040, 1042, 1044, 1045]);
    // la course affiche le restaurant, l'adresse du client, le gain et le paiement
    const [c] = await lignes(`select r.nom, c.adresse_livraison, l.gain_livreur::text, p.mode::text, p.montant::text
      from public.livraisons l join public.commandes c on c.id = l.commande_id
      join public.restaurants r on r.id = c.restaurant_id join public.paiements p on p.commande_id = c.id
      where l.commande_id = $1`, [C_1045]);
    assert.deepEqual(c, { nom: 'Dar Zitouna', adresse_livraison: '27, avenue de Paris, Tunis', gain_livreur: '2.000', mode: 'especes', montant: '25.500' });
  });
});

test('US27 · une course n\'est attribuée qu\'à un seul livreur, et disparaît chez les autres', async () => {
  const yassineDisponible = `update public.profiles set etat_compte = 'actif' where email = 'yassine@mida.test';
                             update public.livreurs l set disponible = true from public.profiles p
                             where p.id = l.id and p.email = 'yassine@mida.test';`;
  await en('sami', async () => {
    await accepterCourse(L_1044);
    const [l] = await lignes(`select etat::text, livreur_id = auth.uid() as moi, acceptee_le is not null as datee
                              from public.livraisons where id = $1`, [L_1044]);
    assert.deepEqual(l, { etat: 'acceptee', moi: true, datee: true });
    await assert.rejects(accepterCourse(L_1044), /Terminez d'abord votre course en cours/);
    await devenir('yassine');
    assert.deepEqual(await numeros(), []);                         // elle a disparu chez les autres
    await assert.rejects(accepterCourse(L_1044), /déjà été acceptée par un autre livreur/);
    await db.exec('reset role');
    const notifs = await lignes(`select titre, message from public.notifications where commande_id = $1 and titre = 'Livreur en route'`, [C_1044]);
    assert.deepEqual(notifs, [{ titre: 'Livreur en route', message: 'Sami Ben Salah livrera votre commande n° 1044.' }]);
  }, yassineDisponible);
  // un livreur déjà en course (Karim) ou un client ne peuvent pas l'accepter
  await en('karim', async () => {
    await assert.rejects(accepterCourse(L_1044), /Terminez d'abord/);
  });
  await en('amine', async () => {
    await assert.rejects(accepterCourse(L_1044), /doit être validé par Mida/);
  });
  await en(null, async () => {
    await assert.rejects(accepterCourse(L_1044), /permission denied/);
  });
});

test('US28 · récupération seulement si la commande est prête, puis en livraison, puis livrée', async () => {
  await en('sami', async () => {
    await accepterCourse(L_1044);
    await assert.rejects(livrerCourse(L_1044), /Confirmez d'abord la récupération/);
    await assert.rejects(recupererCourse(L_1044), /n° 1044 n'est pas encore prête/);
    await devenir('zitouna');
    await requete(`select public.avancer_commande($1, 'prete')`, [C_1044]);
    await devenir('sami');
    await recupererCourse(L_1044);
    assert.equal((await etatDe(C_1044)).etat, 'en_livraison');
    await assert.rejects(recupererCourse(L_1044), /déjà été récupérée/);
    await livrerCourse(L_1044);
    const [c] = await lignes(`select c.etat::text, c.livree_le is not null as datee, l.etat::text as course, p.etat::text as paiement
      from public.commandes c join public.livraisons l on l.commande_id = c.id join public.paiements p on p.commande_id = c.id
      where c.id = $1`, [C_1044]);
    assert.deepEqual(c, { etat: 'livree', datee: true, course: 'livree', paiement: 'paye' });   // carte : déjà payée
    await db.exec('reset role');
    const titres = (await lignes(`select titre from public.notifications where commande_id = $1 order by titre`, [C_1044])).map((n) => n.titre);
    assert.ok(titres.includes('Commande en route') && titres.includes('Commande livrée'));
  });
});

test('US28 · remise d\'une commande en espèces : le paiement est encaissé ; seul son livreur la confirme', async () => {
  await en('sami', async () => {
    await assert.rejects(livrerCourse(L_1046), /ne vous est pas attribuée/);
  });
  await en('amine', async () => {
    await assert.rejects(livrerCourse(L_1046), /ne vous est pas attribuée/);
  });
  await en('karim', async () => {
    await livrerCourse(L_1046);
    assert.deepEqual(await lignes(`select etat::text, paye_le is not null as date from public.paiements where commande_id = $1`, [C_1046]),
      [{ etat: 'paye', date: true }]);
    assert.equal((await etatDe(C_1046)).etat, 'livree');
    // course terminée : il peut en accepter une nouvelle
    await accepterCourse(L_1044);
  });
});

// =====================================================================
// US32 à US37 — administration
// =====================================================================
const R_BEYA = '10000000-0000-4000-8000-000000000004';            // restaurant en attente
const deciderRestaurant = (id, valider, motif = null) =>
  requete(`select public.admin_decider_restaurant($1, $2, $3)`, [id, valider, motif]);
const deciderLivreur = (id, valider, motif = null) =>
  requete(`select public.admin_decider_livreur($1, $2, $3)`, [id, valider, motif]);
const bloquer = (id, oui) => requete(`select public.admin_bloquer_compte($1, $2)`, [id, oui]);

test('US32 · les actions d\'administration sont refusées aux autres comptes', async () => {
  for (const qui of ['amine', 'zitouna', 'sami']) {
    await en(qui, async () => {
      await assert.rejects(deciderRestaurant(R_BEYA, true), /réservée aux administrateurs/);
      await assert.rejects(deciderLivreur(ids.yassine, true), /réservée aux administrateurs/);
      await assert.rejects(bloquer(ids.amine, true), /réservée aux administrateurs/);
    });
  }
  await en(null, async () => {
    await assert.rejects(deciderRestaurant(R_BEYA, true), /permission denied/);
  });
});

test('US33 · l\'admin valide un restaurant : visible des clients, responsable prévenu', async () => {
  await en('admin', async () => {
    await deciderRestaurant(R_BEYA, true);
    await assert.rejects(deciderRestaurant(R_BEYA, true), /déjà été traitée/);
    await devenir('amine');
    assert.ok((await lignes(`select nom from public.restaurants`)).some((r) => r.nom === 'Lella Béya'));
    await db.exec('reset role');
    const [p] = await lignes(`select etat_compte::text from public.profiles where id = $1`, [ids.lellabeya]);
    assert.equal(p.etat_compte, 'actif');
    const notifs = await lignes(`select titre from public.notifications where destinataire_id = $1`, [ids.lellabeya]);
    assert.deepEqual(notifs, [{ titre: 'Restaurant validé' }]);
  });
});

test('US33 · rejet d\'un restaurant : motif obligatoire, invisible des clients', async () => {
  await en('admin', async () => {
    await assert.rejects(deciderRestaurant(R_BEYA, false, '  '), /motif du rejet/);
    await deciderRestaurant(R_BEYA, false, 'Adresse hors zone desservie');
    const [r] = await lignes(`select etat::text, motif_rejet from public.restaurants where id = $1`, [R_BEYA]);
    assert.deepEqual(r, { etat: 'rejete', motif_rejet: 'Adresse hors zone desservie' });
    await devenir('amine');
    assert.ok(!(await lignes(`select nom from public.restaurants`)).some((x) => x.nom === 'Lella Béya'));
  });
});

test('US34 · l\'admin consulte les documents puis valide un livreur, qui peut se mettre disponible', async () => {
  await en('admin', async () => {
    const docs = await lignes(`select type from public.documents_livreur where livreur_id = $1 order by type`, [ids.yassine]);
    assert.deepEqual(docs.map((d) => d.type), ['carte_grise', 'cin', 'permis']);
    await deciderLivreur(ids.yassine, true);
    assert.deepEqual(await lignes(`select distinct etat::text from public.documents_livreur where livreur_id = $1`, [ids.yassine]),
      [{ etat: 'valide' }]);
    await devenir('yassine');
    await disponible(true);
    assert.deepEqual(await numeros(), [1044]);
    await db.exec('reset role');
    assert.deepEqual(await lignes(`select titre from public.notifications where destinataire_id = $1`, [ids.yassine]),
      [{ titre: 'Compte livreur activé' }]);
  });
});

test('US34 · rejet d\'un livreur : motif obligatoire, documents refusés', async () => {
  await en('admin', async () => {
    await assert.rejects(deciderLivreur(ids.yassine, false), /motif du rejet/);
    await deciderLivreur(ids.yassine, false, 'Photo de la carte grise illisible');
    const [p] = await lignes(`select etat_compte::text from public.profiles where id = $1`, [ids.yassine]);
    assert.equal(p.etat_compte, 'rejete');
    await assert.rejects(deciderLivreur(ids.sami, true), /déjà été traitée/);
    await assert.rejects(deciderLivreur(ids.amine, true), /Livreur introuvable/);
  });
});

test('US35 · bloquer puis réactiver : client, livreur et responsable (avec son restaurant)', async () => {
  await en('admin', async () => {
    await bloquer(ids.amine, true);
    await assert.rejects(bloquer(ids.amine, true), /déjà bloqué/);
    await bloquer(ids.sami, true);
    await bloquer(ids.zitouna, true);
    await assert.rejects(bloquer(ids.admin, true), /administrateur/);
    const etats = async () => lignes(`select
        (select etat_compte::text from public.profiles where id = $1) as client,
        (select disponible from public.livreurs where id = $2) as livreur_dispo,
        (select etat::text from public.restaurants where responsable_id = $3) as restaurant,
        (select ouvert from public.restaurants where responsable_id = $3) as ouvert`, [ids.amine, ids.sami, ids.zitouna]);
    assert.deepEqual(await etats(), [{ client: 'bloque', livreur_dispo: false, restaurant: 'bloque', ouvert: false }]);
    // un client bloqué ne peut plus commander
    await devenir('amine');
    await assert.rejects(requete(`select public.passer_commande($1, $2::jsonb, 'x')`,
      ['10000000-0000-4000-8000-000000000002', JSON.stringify([{ plat_id: '40000000-0000-4000-8000-000000000008', quantite: 1 }])]), /bloqu|suspendu/i);
    await devenir('admin');
    await bloquer(ids.amine, false);
    await bloquer(ids.zitouna, false);
    assert.deepEqual((await etats())[0].client, 'actif');
    assert.deepEqual((await etats())[0].restaurant, 'actif');
    await assert.rejects(bloquer(ids.leila, false), /n'est pas bloqué/);
  });
});

test('US36 · l\'admin lit toutes les commandes avec leur paiement', async () => {
  await en('admin', async () => {
    assert.deepEqual(await numeros(), [1040, 1042, 1043, 1044, 1045, 1046]);
    const [p] = await lignes(`select p.mode::text, p.etat::text, p.reference_passerelle from public.paiements p
                              join public.commandes c on c.id = p.commande_id where c.numero = 1043`);
    assert.deepEqual(p, { mode: 'carte', etat: 'rembourse', reference_passerelle: 'pi_test_1043' });
  });
});

test('US37 · l\'admin règle les frais (pour les commandes suivantes) et les catégories', async () => {
  await en('admin', async () => {
    assert.equal(await nbModifiees(`update public.parametres set frais_livraison = 3.000, commission_pct = 12, gain_livreur = 2.500`), 1);
    await assert.rejects(lignes(`update public.parametres set frais_livraison = 500`), /check/i);
    await requete(`insert into public.categories_restaurant (nom, ordre) values ('Pizzas', 9)`);
    await assert.rejects(requete(`insert into public.categories_restaurant (nom) values ('  ')`), /check/i);
    // la commande suivante prend les nouveaux frais ; les anciennes gardent les leurs
    await devenir('amine');
    await requete(`select public.passer_commande($1, $2::jsonb, '12, rue du Jasmin')`,
      ['10000000-0000-4000-8000-000000000002', JSON.stringify([{ plat_id: '40000000-0000-4000-8000-000000000008', quantite: 1 }])]);
    const fr = await lignes(`select numero, frais_livraison::text from public.commandes where client_id = auth.uid() order by numero desc limit 2`);
    assert.equal(fr[0].frais_livraison, '3.000');
    assert.equal(fr[1].frais_livraison, '2.500');
    assert.ok((await lignes(`select nom from public.categories_restaurant`)).some((c) => c.nom === 'Pizzas'));
  });
  await en('zitouna', async () => {
    assert.equal(await nbModifiees(`update public.parametres set frais_livraison = 0`), 0);
    await assert.rejects(requete(`insert into public.categories_restaurant (nom) values ('Burgers')`), RLS);
  });
});

// =====================================================================
// US23 — notifications push (jetons des téléphones + appel de l'Edge Function)
// =====================================================================
const JETON = 'fcm-jeton-de-test-0123456789-abcdefghijklmnopqrstuvwxyz';
const enregistrer = (jeton, plateforme = 'android') =>
  requete(`select public.enregistrer_jeton($1, $2)`, [jeton, plateforme]);
const SECRETS_PUSH = `insert into vault.decrypted_secrets values
  ('push_url', 'https://exemple.supabase.co/functions/v1/envoyer-push'), ('push_secret', 'secret-de-test')`;

test('US23 · le client enregistre le jeton de son téléphone, une seule fois', async () => {
  await en('youssef', async () => {
    await enregistrer(JETON);
    await enregistrer(JETON); // relancement de l'appli : pas de doublon
    assert.deepEqual(await lignes(`select token, plateforme from public.device_tokens`),
      [{ token: JETON, plateforme: 'android' }]);
    await assert.rejects(enregistrer('court'), /Jeton d'appareil invalide/);
    await assert.rejects(enregistrer(JETON + '-2', 'windows'), /device_tokens_plateforme_check/);
  });
  await en(null, async () => {
    await assert.rejects(enregistrer(JETON), /permission denied/);
  });
});

test('US23 · le téléphone passe à un autre compte : le jeton change de propriétaire', async () => {
  await en('youssef', async () => {
    await enregistrer(JETON);
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.leila]);
    await db.exec('set local role authenticated');
    await enregistrer(JETON);
    assert.deepEqual(await lignes(`select token from public.device_tokens`), [{ token: JETON }]);
    await db.exec('reset role');
    const [j] = await lignes(`select user_id from public.device_tokens where token = $1`, [JETON]);
    assert.equal(j.user_id, ids.leila);
  });
});

test('US23 · à la déconnexion, le client supprime son jeton (et pas celui des autres)', async () => {
  await en('youssef', async () => {
    await enregistrer(JETON);
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.leila]);
    await db.exec('set local role authenticated');
    assert.equal(await nbModifiees(`delete from public.device_tokens where token = $1`, [JETON]), 0);
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [ids.youssef]);
    await db.exec('set local role authenticated');
    assert.equal(await nbModifiees(`delete from public.device_tokens where token = $1`, [JETON]), 1);
  });
});

test('US23 · commande acceptée : la notification part en push vers l\'Edge Function', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    const appels = await lignes(`select url, body, headers from net.appels`);
    assert.equal(appels.length, 1);
    const [n] = await lignes(`select id from public.notifications where commande_id = $1 and destinataire_id = $2`, [C_1045, ids.youssef]);
    assert.equal(appels[0].url, 'https://exemple.supabase.co/functions/v1/envoyer-push');
    assert.deepEqual(appels[0].body, { notification_id: n.id });
    assert.equal(appels[0].headers['x-mida-secret'], 'secret-de-test');
  }, `${SECRETS_PUSH};
      insert into public.device_tokens (user_id, token, plateforme) values ('${ids.youssef}', '${JETON}', 'android')`);
});

test('US23 · pas d\'appel sans téléphone enregistré, ni sans secrets (et la commande passe quand même)', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    assert.equal((await lignes(`select count(*)::int as n from net.appels`))[0].n, 0);
    assert.equal((await etatDe(C_1045)).etat, 'acceptee');
  }, SECRETS_PUSH);
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    assert.equal((await lignes(`select count(*)::int as n from net.appels`))[0].n, 0);
  }, `insert into public.device_tokens (user_id, token, plateforme) values ('${ids.youssef}', '${JETON}', 'android')`);
});

// =====================================================================
// US38 / US48 — avis du client après la livraison
// =====================================================================
const noter = (commande, noteResto, comResto = null, noteLivreur = null, comLivreur = null) =>
  requete(`select public.noter_commande($1, $2, $3, $4, $5)`, [commande, noteResto, comResto, noteLivreur, comLivreur]);
const avisDe = (commande) => lignes(
  `select note, commentaire, restaurant_id is not null as resto, livreur_id is not null as livreur
   from public.avis where commande_id = $1 order by resto desc`, [commande]);
const C_1042 = '60000000-0000-4000-8000-000000001042';           // livrée et déjà notée

test('US38 · le client note le restaurant et le livreur d\'une commande livrée ; ils sont prévenus', async () => {
  await en('amine', async () => {
    await noter(C_1040, 4, '  Brik bien croustillante  ', 5, '');
    assert.deepEqual(await avisDe(C_1040), [
      { note: 4, commentaire: 'Brik bien croustillante', resto: true, livreur: false },
      { note: 5, commentaire: null, resto: false, livreur: true },
    ]);
    await db.exec('reset role');
    const notifs = await lignes(`select p.email, n.titre, n.message, n.type from public.notifications n
      join public.profiles p on p.id = n.destinataire_id where n.type = 'avis' and n.commande_id = $1 order by p.email`, [C_1040]);
    assert.deepEqual(notifs, [
      { email: 'babsouika@mida.test', titre: 'Nouvel avis ★★★★☆', message: 'Commande n° 1040, 4/5 : « Brik bien croustillante »', type: 'avis' },
      { email: 'sami@mida.test', titre: 'Nouvel avis ★★★★★', message: 'Un client a noté la commande n° 1040 : 5/5.', type: 'avis' },
    ]);
  });
});

test('US38 · la note du livreur est facultative ; une seule fois par commande', async () => {
  await en('amine', async () => {
    await noter(C_1040, 3);
    assert.equal((await avisDe(C_1040)).length, 1);
    await assert.rejects(noter(C_1040, 5), /déjà donné votre avis/);
    await assert.rejects(noter(C_1042, 5), /déjà donné votre avis/);
  });
});

test('US38 · refus : commande pas encore livrée, d\'un autre client, note hors 1-5, commentaire trop long', async () => {
  await en('amine', async () => {
    await assert.rejects(noter(C_1046, 5), /une fois la commande livrée/);
    await assert.rejects(noter(C_1040, 0), /de 1 à 5 étoiles/);
    await assert.rejects(noter(C_1040, null), /de 1 à 5 étoiles/);
    await assert.rejects(noter(C_1040, 4, null, 6), /de 1 à 5 étoiles/);
    await assert.rejects(noter(C_1040, 4, 'x'.repeat(501)), /500 caractères/);
    assert.deepEqual(await avisDe(C_1040), []);
  });
  await en('leila', async () => {
    await assert.rejects(noter(C_1040, 5), /Commande introuvable/);
  });
  await en(null, async () => {
    await assert.rejects(noter(C_1040, 5), /permission denied/);
  });
});

test('US48 · le restaurant lit les avis reçus, avec le nom du client et le numéro de commande', async () => {
  await en('zitouna', async () => {
    const avis = await lignes(`select a.note, a.commentaire, c.numero::int as numero, p.nom is not null as nom_visible
      from public.avis a join public.commandes c on c.id = a.commande_id
      join public.profiles p on p.id = a.client_id
      where a.restaurant_id = $1`, [R_ZITOUNA]);
    assert.deepEqual(avis, [{ note: 5, commentaire: 'Couscous généreux, comme chez ma grand-mère. Merci !', numero: 1042, nom_visible: true }]);
  });
});

// =====================================================================
// US39 — historique des commandes du restaurant
// =====================================================================
test('US39 · le restaurant filtre ses commandes par état et par date, sans voir celles des autres', async () => {
  await en('zitouna', async () => {
    const toutes = (await lignes(`select numero::int as numero from public.commandes order by created_at desc`)).map((r) => r.numero);
    assert.deepEqual(toutes, [1045, 1044, 1042]);
    const livrees = await lignes(`select numero::int as numero, total::text as total from public.commandes
      where etat = 'livree' and created_at >= now() - interval '7 days' order by created_at desc`);
    assert.deepEqual(livrees, [{ numero: 1042, total: '33.500' }]);
  });
});

// =====================================================================
// US42 — historique des courses et gains du livreur
// =====================================================================
test('US42 · le livreur voit ses courses livrées, ses gains et sa note ; pas celles des autres', async () => {
  await en('sami', async () => {
    const courses = await lignes(`select c.numero::int as numero, r.nom, l.gain_livreur::text as gain
      from public.livraisons l join public.commandes c on c.id = l.commande_id
      join public.restaurants r on r.id = c.restaurant_id
      where l.livreur_id = auth.uid() and l.etat = 'livree' order by l.livree_le desc`);
    assert.deepEqual(courses.map((c) => [c.numero, c.gain]), [[1042, '2.000'], [1040, '2.000']]);
    assert.equal(courses[0].nom, 'Dar Zitouna');
    const [note] = await lignes(`select avg(note)::numeric(3,1)::text as note, count(*)::int as nb from public.avis where livreur_id = auth.uid()`);
    assert.deepEqual(note, { note: '4.0', nb: 1 });
    assert.deepEqual(await lignes(`select 1 from public.livraisons where commande_id = $1`, [C_1046]), []);
  });
});

// =====================================================================
// US43 — notification de chaque nouvelle course
// =====================================================================
test('US43 · une nouvelle course est annoncée aux livreurs validés, disponibles et libres seulement', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    const notifs = await lignes(`select p.email, n.titre, n.message from public.notifications n
      join public.profiles p on p.id = n.destinataire_id where n.type = 'course' and n.commande_id = $1`, [C_1045]);
    // Karim est occupé (n° 1046), Yassine pas encore validé
    assert.equal(notifs.length, 1);
    assert.equal(notifs[0].email, 'sami@mida.test');
    assert.equal(notifs[0].titre, 'Nouvelle course');
    assert.match(notifs[0].message, /^Dar Zitouna \(.+\) → 27, avenue de Paris, Tunis · gain 2,000 DT$/);
  });
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    assert.equal((await lignes(`select count(*)::int as n from public.notifications where type = 'course' and commande_id = $1`, [C_1045]))[0].n, 0);
  }, `update public.livreurs set disponible = false where id = '${ids.sami}'`);
});

test('US43 · la notification de course part en push vers le téléphone du livreur', async () => {
  await en('zitouna', async () => {
    await requete(`select public.accepter_commande($1)`, [C_1045]);
    await db.exec('reset role');
    const [n] = await lignes(`select id from public.notifications where type = 'course' and commande_id = $1`, [C_1045]);
    const appels = await lignes(`select body from net.appels`);
    assert.ok(appels.some((a) => a.body.notification_id === n.id));
  }, `${SECRETS_PUSH};
      insert into public.device_tokens (user_id, token, plateforme) values ('${ids.sami}', '${JETON}', 'android')`);
});

// =====================================================================
// US44 — statistiques d'un restaurant
// =====================================================================
const statsResto = async (restaurant, jours = 30) =>
  (await lignes(`select public.statistiques_restaurant($1, $2) as s`, [restaurant, jours]))[0].s;

test('US44 · le restaurant voit ses ventes, ses commandes par jour et ses plats les plus vendus', async () => {
  await en('zitouna', async () => {
    const s = await statsResto(R_ZITOUNA);
    // 30 jours : n° 1042 (livrée), 1044 (en préparation), 1045 (en attente)
    assert.equal(s.commandes, 3);
    assert.equal(s.livrees, 1);
    assert.equal(s.refusees, 0);
    assert.equal(Number(s.ventes), 31);
    assert.equal(Number(s.panier_moyen), 31);
    assert.equal(Number(s.commission_pct), 10);
    assert.equal(Number(s.commission), 3.1);
    assert.equal(s.par_jour.length, 30);
    assert.equal(s.par_jour.reduce((n, j) => n + j.commandes, 0), 3);
    assert.deepEqual(s.top_plats.map((p) => [p.nom, p.quantite, Number(p.ventes)]),
      [['Couscous à l\'agneau', 1, 18], ['Couscous aux légumes', 1, 13]]);
    assert.equal(Number(s.note_moyenne), 5);
    assert.equal(s.nb_avis, 1);
    // une période plus courte : la commande livrée il y a 5 jours n'y est plus
    const jour = await statsResto(R_ZITOUNA, 1);
    assert.equal(jour.livrees, 0);
    assert.equal(jour.par_jour.length, 1);
  });
});

test('US44 · un restaurant ne voit pas les chiffres d\'un autre ; période bornée', async () => {
  await en('zitouna', async () => {
    const s = await statsResto(R_KANOUN);
    assert.equal(s.commandes, 0);
    assert.equal(Number(s.ventes), 0);
    await assert.rejects(statsResto(R_ZITOUNA, 0), /Période invalide/);
    await assert.rejects(statsResto(R_ZITOUNA, 400), /Période invalide/);
  });
  await en(null, async () => {
    await assert.rejects(statsResto(R_ZITOUNA), /permission denied/);
  });
});

// =====================================================================
// US45 — statistiques globales (administrateur)
// =====================================================================
test('US45 · l\'administrateur voit les chiffres de toute la plateforme', async () => {
  await en('admin', async () => {
    const [{ s }] = await lignes(`select public.statistiques_plateforme(30) as s`);
    // 7 commandes du jeu de test (1040 à 1046, sauf 1041 inexistante)
    assert.equal(s.commandes, 6);
    assert.equal(s.livrees, 2);
    assert.equal(s.refusees, 1);
    assert.equal(Number(s.chiffre_affaires), 49);          // 15,500 + 33,500
    assert.equal(Number(s.ventes_restaurants), 44);        // 13 + 31
    assert.equal(Number(s.frais_livraison), 5);
    assert.equal(Number(s.commissions), 4.4);
    assert.equal(Number(s.gains_livreurs), 4);
    assert.equal(s.par_jour.length, 30);
    assert.deepEqual(s.top_restaurants.map((r) => r.nom), ['Dar Zitouna', 'Brik Bab Souika']);
    assert.ok(s.nouveaux_clients >= 3);
    assert.equal(s.reclamations_ouvertes, 1);
  });
});

test('US45 · statistiques globales refusées aux autres comptes', async () => {
  for (const qui of ['amine', 'zitouna', 'sami']) {
    await en(qui, async () => {
      await assert.rejects(lignes(`select public.statistiques_plateforme(30)`), /réservée aux administrateurs/);
    });
  }
});

// =====================================================================
// US49 — réclamations
// =====================================================================
const C_1042_R = '60000000-0000-4000-8000-000000001042';
const signaler = (commande, motif = 'Plat manquant', description = null) =>
  requete(`insert into public.reclamations (commande_id, client_id, motif, description) values ($1, auth.uid(), $2, $3) returning id, etat::text`,
    [commande, motif, description]);
const traiter = (id, resolue, reponse, montant = null) =>
  requete(`select public.traiter_reclamation($1, $2, $3, $4)`, [id, resolue, reponse, montant]);

test('US49 · le client signale un problème sur une commande livrée ; les champs de l\'admin sont ignorés', async () => {
  await en('amine', async () => {
    const r = await requete(`insert into public.reclamations (commande_id, client_id, motif, description, etat, reponse, montant_rembourse)
      values ($1, auth.uid(), '  Plat froid ou abîmé ', '  Le couscous est arrivé froid. ', 'resolue', 'ok', 30) returning *`, [C_1042_R]);
    const [x] = r.rows;
    assert.equal(x.etat, 'ouverte');
    assert.equal(x.motif, 'Plat froid ou abîmé');
    assert.equal(x.description, 'Le couscous est arrivé froid.');
    assert.equal(x.reponse, null);
    assert.equal(x.montant_rembourse, null);
  });
});

test('US49 · refus : commande non livrée, déjà signalée, trop ancienne, d\'un autre client', async () => {
  await en('amine', async () => {
    await assert.rejects(signaler(C_1046), /une fois la commande livrée/);          // en livraison
    await assert.rejects(signaler(C_1040), /déjà en cours/);                       // réclamation du jeu de test
    await assert.rejects(signaler(C_1042_R, ' '), /reclamations_motif_longueur/);
  });
  await en('amine', async () => {
    await assert.rejects(signaler(C_1042_R), /délai de 7 jours/);
  }, `update public.commandes set livree_le = now() - interval '8 days' where id = '${C_1042_R}'`);
  await en('leila', async () => {
    await assert.rejects(signaler(C_1042_R), /Commande introuvable/);
  });
});

test('US49 · l\'admin résout avec un remboursement ; le client est prévenu', async () => {
  await en('admin', async () => {
    const [r] = await lignes(`select id from public.reclamations where commande_id = $1`, [C_1040]);
    await assert.rejects(traiter(r.id, true, '  '), /Écrivez une réponse/);
    await assert.rejects(traiter(r.id, true, 'Désolés', 20), /au total de la commande \(15,500 DT\)/);
    await traiter(r.id, true, 'Désolés pour le fricassé manquant.', 2.5);
    const [x] = await lignes(`select etat::text, reponse, montant_rembourse::text as montant, traitee_par is not null as par, traitee_le is not null as le
      from public.reclamations where id = $1`, [r.id]);
    assert.deepEqual(x, { etat: 'resolue', reponse: 'Désolés pour le fricassé manquant.', montant: '2.500', par: true, le: true });
    await assert.rejects(traiter(r.id, false, 'Encore'), /déjà été traitée/);
    await devenir('amine');
    const [n] = await lignes(`select titre, message from public.notifications where type = 'reclamation'`);
    assert.deepEqual(n, { titre: 'Réclamation résolue',
      message: 'Commande n° 1040 : Désolés pour le fricassé manquant. Mida vous rembourse 2,500 DT.' });
    // le client relit sa réclamation et la réponse
    assert.equal((await lignes(`select etat::text from public.reclamations where commande_id = $1`, [C_1040]))[0].etat, 'resolue');
  });
});

test('US49 · rejet sans remboursement ; traitement réservé à l\'admin', async () => {
  await en('admin', async () => {
    const [r] = await lignes(`select id from public.reclamations where commande_id = $1`, [C_1040]);
    await traiter(r.id, false, 'Votre commande était complète d\'après le restaurant.', 10);
    const [x] = await lignes(`select etat::text, montant_rembourse from public.reclamations where id = $1`, [r.id]);
    assert.deepEqual(x, { etat: 'rejetee', montant_rembourse: null });
  });
  await en('amine', async () => {
    const [r] = await lignes(`select id from public.reclamations where commande_id = $1`, [C_1040]);
    await assert.rejects(traiter(r.id, true, 'Je me rembourse', 15), /réservée aux administrateurs/);
    assert.equal(await nbModifiees(`update public.reclamations set etat = 'resolue'`), 0);
  });
});

// =====================================================================
// US47 — plusieurs adresses de livraison
// =====================================================================
test('US47 · le client enregistre plusieurs adresses, en choisit une par défaut ; les autres ne les voient pas', async () => {
  await en('amine', async () => {
    const avant = (await lignes(`select libelle from public.adresses order by libelle`)).map((a) => a.libelle);
    assert.ok(avant.length >= 2);
    await requete(`insert into public.adresses (client_id, libelle, rue, ville) values (auth.uid(), 'Chez mes parents', '3, rue de Marseille', 'Sousse')`);
    // changer l'adresse par défaut : d'abord retirer l'ancienne
    await requete(`update public.adresses set par_defaut = false where client_id = auth.uid() and par_defaut`);
    await requete(`update public.adresses set par_defaut = true where libelle = 'Chez mes parents'`);
    const defauts = await lignes(`select libelle from public.adresses where par_defaut`);
    assert.deepEqual(defauts, [{ libelle: 'Chez mes parents' }]);
    // deux adresses par défaut : refusé
    await assert.rejects(requete(`update public.adresses set par_defaut = true`), /adresses_une_par_defaut/);
    assert.equal(await nbModifiees(`delete from public.adresses where libelle = 'Chez mes parents'`), 1);
  });
  await en('leila', async () => {
    assert.equal((await lignes(`select count(*)::int as n from public.adresses where client_id <> auth.uid()`))[0].n, 0);
  });
});

// =====================================================================
// US41, US46 — cartes : point de livraison, position du livreur
// =====================================================================
const partager = (lat, lng) => requete(`select public.partager_position($1, $2) as ok`, [lat, lng]);
const positionDe = async (commande) =>
  (await lignes(`select livreur_latitude as lat, livreur_longitude as lng, position_maj_le is not null as datee
                 from public.livraisons where commande_id = $1`, [commande]))[0];

test('US41 · le point de livraison choisi sur la carte est gardé dans la commande', async () => {
  await en('amine', async () => {
    const { rows: [{ r }] } = await requete(`select public.passer_commande($1, $2::jsonb, $3, null, $4, $5) as r`,
      [R_ZITOUNA, JSON.stringify([{ plat_id: P_AGNEAU, quantite: 1 }]), '12, rue du Jasmin, La Marsa', 36.8782, 10.3247]);
    assert.deepEqual(await lignes(`select latitude, longitude from public.commandes where id = $1`, [r.id]),
      [{ latitude: 36.8782, longitude: 10.3247 }]);
    // sans point (anciennes versions de l'appli) : la commande passe quand même
    const { rows: [{ r: r2 }] } = await passer([{ plat_id: P_AGNEAU, quantite: 1 }]);
    assert.deepEqual(await lignes(`select latitude from public.commandes where id = $1`, [r2.id]), [{ latitude: null }]);
    // une seule coordonnée, ou hors limites : refusé
    for (const [lat, lng] of [[36.8, null], [null, 10.2], [95, 10.2], [36.8, 190]]) {
      await assert.rejects(requete(`select public.passer_commande($1, $2::jsonb, 'x', null, $3, $4)`,
        [R_ZITOUNA, JSON.stringify([{ plat_id: P_AGNEAU, quantite: 1 }]), lat, lng]), /Point de livraison invalide/);
    }
  });
});

test('US41 · le livreur lit la position du restaurant et du client de sa course', async () => {
  await en('karim', async () => {
    const [c] = await lignes(`select c.latitude as lat_client, c.longitude as lng_client, r.latitude as lat_resto
      from public.livraisons l join public.commandes c on c.id = l.commande_id
      join public.restaurants r on r.id = c.restaurant_id where l.id = $1`, [L_1046]);
    assert.equal(c.lat_client, 36.8380);
    assert.equal(c.lng_client, 10.2400);
    assert.ok(c.lat_resto !== null, 'position du restaurant attendue');
  });
});

test('US46 · le livreur partage sa position pendant la course ; seul le client de la commande la voit', async () => {
  await en('karim', async () => {
    assert.deepEqual((await partager(36.8401, 10.2311)).rows, [{ ok: true }]);
    assert.deepEqual(await positionDe(C_1046), { lat: 36.8401, lng: 10.2311, datee: true });
    await devenir('amine');                                           // le client de la commande
    assert.deepEqual(await positionDe(C_1046), { lat: 36.8401, lng: 10.2311, datee: true });
    await devenir('leila');                                           // une autre cliente
    assert.equal(await positionDe(C_1046), undefined);
    // personne ne modifie la position directement, pas même le client
    await devenir('amine');
    assert.equal(await nbModifiees(`update public.livraisons set livreur_latitude = 1 where commande_id = $1`, [C_1046]), 0);
    await assert.rejects(partager(36.8, 10.2), /Seul un livreur validé/);
  });
});

test('US46 · sans course en cours rien n\'est enregistré ; la position est effacée à la livraison', async () => {
  await en('sami', async () => {
    assert.deepEqual((await partager(36.81, 10.18)).rows, [{ ok: false }]);   // Sami n'a pas de course en cours
    assert.equal((await lignes(`select count(*)::int as n from public.livraisons where livreur_latitude is not null`))[0].n, 0);
    await assert.rejects(partager(91, 10.18), /Position invalide/);
    await assert.rejects(partager(null, 10.18), /Position invalide/);
  });
  await en('karim', async () => {
    await partager(36.8401, 10.2311);
    await livrerCourse(L_1046);
    await devenir('amine');
    assert.deepEqual(await positionDe(C_1046), { lat: null, lng: null, datee: false });
  });
});
