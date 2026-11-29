-- =====================================================================
-- Mida — US41 (itinéraire du livreur) et US46 (position du livreur)
-- ---------------------------------------------------------------------
-- • La commande garde le point de livraison choisi par le client sur la
--   carte (colonnes latitude / longitude existantes) : passer_commande
--   reçoit deux paramètres facultatifs. Les anciennes versions de l'appli
--   (sans point) continuent de fonctionner.
-- • La position du livreur est rangée DANS LA COURSE (livraisons), pas
--   dans sa fiche : le client ne la voit que par la règle de lecture des
--   livraisons de SES commandes, et seulement pendant la course — elle
--   est effacée dès que la course est livrée ou annulée (US46 : « le
--   livreur partage sa position seulement pendant une course »).
-- • Le livreur l'envoie par public.partager_position (les applications
--   ne modifient pas les livraisons directement).
-- =====================================================================

alter table public.livraisons
  add column livreur_latitude  double precision check (livreur_latitude between -90 and 90),
  add column livreur_longitude double precision check (livreur_longitude between -180 and 180),
  add column position_maj_le   timestamptz;
comment on column public.livraisons.livreur_latitude is
  'Dernière position du livreur pendant la course (US46) ; effacée à la fin de la course.';

-- ---------------------------------------------------------------------
-- Position effacée dès que la course n'est plus en cours
-- ---------------------------------------------------------------------
create function private.effacer_position_course()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.etat not in ('acceptee', 'recuperee') then
    new.livreur_latitude := null;
    new.livreur_longitude := null;
    new.position_maj_le := null;
  end if;
  return new;
end;
$$;
create trigger effacer_position_course before insert or update on public.livraisons
  for each row execute function private.effacer_position_course();

-- ---------------------------------------------------------------------
-- Le livreur partage sa position (toutes les quelques secondes)
-- ---------------------------------------------------------------------
-- Renvoie false s'il n'a pas de course en cours (rien n'est enregistré).
create function public.partager_position(p_latitude double precision, p_longitude double precision)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.est_livreur_actif() then
    raise exception 'Seul un livreur validé peut partager sa position' using errcode = '42501';
  end if;
  if p_latitude is null or p_longitude is null
     or p_latitude not between -90 and 90 or p_longitude not between -180 and 180 then
    raise exception 'Position invalide' using errcode = 'P0001';
  end if;
  update public.livraisons
     set livreur_latitude = p_latitude, livreur_longitude = p_longitude, position_maj_le = now()
   where livreur_id = (select auth.uid()) and etat in ('acceptee', 'recuperee');
  return found;
end;
$$;
revoke execute on function public.partager_position(double precision, double precision) from public, anon;
grant execute on function public.partager_position(double precision, double precision) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- passer_commande : point de livraison facultatif
-- ---------------------------------------------------------------------
-- L'ancienne signature est retirée (sinon un appel à 4 paramètres serait
-- ambigu) ; la nouvelle accepte toujours ces 4 paramètres seuls.
drop function public.passer_commande(uuid, jsonb, text, text);

create function public.passer_commande(
  p_restaurant uuid,
  p_lignes     jsonb,
  p_adresse    text,
  p_remarque   text default null,
  p_latitude   double precision default null,
  p_longitude  double precision default null
)
returns jsonb
language plpgsql
security definer                     -- les applications n'ont pas le droit de créer une commande
set search_path = ''
as $$
declare
  v_client      uuid := (select auth.uid());
  v_adresse     text := trim(coalesce(p_adresse, ''));
  v_remarque    text := nullif(trim(coalesce(p_remarque, '')), '');
  v_ligne       jsonb;
  v_plat        public.plats;
  v_quantite    integer;
  v_sous_total  numeric(10, 3) := 0;
  v_frais       numeric(10, 3);
  v_commande    public.commandes;
  v_responsable uuid;
begin
  if v_client is null or private.role_actuel() is distinct from 'client' then
    raise exception 'Seul un compte client peut passer commande' using errcode = '42501';
  end if;
  if exists (select 1 from public.profiles where id = v_client and etat_compte = 'bloque') then
    raise exception 'Votre compte est bloqué : contactez le support Mida' using errcode = '42501';
  end if;
  if v_adresse = '' then
    raise exception 'L''adresse de livraison est obligatoire' using errcode = 'P0001';
  end if;
  if length(v_adresse) > 300 or length(coalesce(v_remarque, '')) > 300 then
    raise exception 'Adresse ou remarque trop longue (300 caractères au plus)' using errcode = 'P0001';
  end if;
  -- Point de livraison (US41, US46) : facultatif, mais les deux coordonnées ensemble.
  if (p_latitude is null) <> (p_longitude is null)
     or p_latitude not between -90 and 90 or p_longitude not between -180 and 180 then
    raise exception 'Point de livraison invalide' using errcode = 'P0001';
  end if;
  if jsonb_typeof(p_lignes) is distinct from 'array' or jsonb_array_length(p_lignes) = 0 then
    raise exception 'Votre panier est vide' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_lignes) > 30 then
    raise exception 'Trop de plats différents dans une même commande (30 au plus)' using errcode = 'P0001';
  end if;
  if (select count(distinct x ->> 'plat_id') from jsonb_array_elements(p_lignes) x) <> jsonb_array_length(p_lignes) then
    raise exception 'Un même plat apparaît deux fois dans le panier' using errcode = 'P0001';
  end if;

  -- Chaque plat : du restaurant choisi, disponible, quantité raisonnable ; prix du menu.
  for v_ligne in select * from jsonb_array_elements(p_lignes) loop
    v_quantite := case when (v_ligne ->> 'quantite') ~ '^[0-9]{1,3}$' then (v_ligne ->> 'quantite')::integer end;
    if v_quantite is null or v_quantite not between 1 and 20 then
      raise exception 'Quantité invalide : de 1 à 20 par plat' using errcode = 'P0001';
    end if;
    select p.* into v_plat
    from public.plats p
    where p.id::text = v_ligne ->> 'plat_id' and p.restaurant_id = p_restaurant;
    if not found then
      raise exception 'Un plat de votre panier n''est plus au menu de ce restaurant' using errcode = 'P0001';
    end if;
    if not v_plat.disponible then
      raise exception 'Le plat « % » est indisponible pour le moment', v_plat.nom using errcode = 'P0001';
    end if;
    v_sous_total := v_sous_total + v_plat.prix * v_quantite;
  end loop;

  select frais_livraison into v_frais from public.parametres where id = 1;
  v_frais := coalesce(v_frais, 0);

  -- Le déclencheur restaurant_ouvert refuse ici un restaurant fermé ou non validé.
  insert into public.commandes (client_id, restaurant_id, adresse_livraison, latitude, longitude, etat,
                                sous_total, frais_livraison, total, remarque)
  values (v_client, p_restaurant, v_adresse, p_latitude, p_longitude, 'en_attente',
          v_sous_total, v_frais, v_sous_total + v_frais, v_remarque)
  returning * into v_commande;

  -- Nom et prix copiés : la commande garde ses montants si le menu change ensuite.
  insert into public.lignes_commande (commande_id, plat_id, nom_plat, quantite, prix_unitaire, remarque)
  select v_commande.id, p.id, p.nom, (x ->> 'quantite')::integer, p.prix,
         nullif(left(trim(coalesce(x ->> 'remarque', '')), 200), '')
  from jsonb_array_elements(p_lignes) x
  join public.plats p on p.id::text = x ->> 'plat_id';

  insert into public.paiements (commande_id, mode, montant, etat)
  values (v_commande.id, 'especes', v_commande.total, 'en_attente');

  select responsable_id into v_responsable from public.restaurants where id = p_restaurant;
  insert into public.notifications (destinataire_id, titre, message, type, commande_id)
  values (v_responsable, 'Nouvelle commande',
          format('Commande n° %s à accepter : %s, paiement en espèces.', v_commande.numero, private.montant_dt(v_commande.total)),
          'commande', v_commande.id);

  return jsonb_build_object(
    'id', v_commande.id,
    'numero', v_commande.numero,
    'sous_total', v_commande.sous_total,
    'frais_livraison', v_commande.frais_livraison,
    'total', v_commande.total
  );
end;
$$;

revoke execute on function public.passer_commande(uuid, jsonb, text, text, double precision, double precision) from public, anon;
grant execute on function public.passer_commande(uuid, jsonb, text, text, double precision, double precision)
  to authenticated, service_role;
