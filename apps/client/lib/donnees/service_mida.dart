import 'package:latlong2/latlong.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../panier/panier.dart';
import 'format.dart';
import 'modeles.dart';

/// Données de Mida lues et écrites par l'appli client (remplaçable dans les tests).
abstract class ServiceMida {
  /// Restaurants validés par Mida, ouverts ou fermés (US15).
  Future<List<RestaurantCatalogue>> restaurants();

  /// Catégories de restaurants, pour le filtre du catalogue (US16).
  Future<List<CategorieRestaurant>> categoriesRestaurant();

  /// Menu d'un restaurant : rubriques, plats (disponibles ou non) et horaires du jour (US17).
  Future<MenuRestaurant> menu(String restaurantId);

  /// Frais de livraison actuels (paramètres de la plateforme), pour l'aperçu du panier.
  Future<double> fraisLivraison();

  /// Passe la commande (US19, paiement en espèces). Le serveur recalcule tous les montants.
  /// [point] : point de livraison placé sur la carte (US41), facultatif.
  Future<CommandePassee> passerCommande({
    required String restaurantId,
    required List<LignePanier> lignes,
    required String adresse,
    String? remarque,
    LatLng? point,
  });

  /// Une commande du client connecté, avec son détail (US20).
  Future<CommandeClient> commande(String id);

  /// Commandes du client encore en cours (pour l'accès au suivi depuis l'accueil).
  Future<List<CommandeClient>> commandesEnCours();

  /// Toutes les commandes du client connecté, de la plus récente à la plus ancienne (US22).
  Future<List<CommandeClient>> mesCommandes();

  /// Appelle [rappel] à chaque changement de la commande (temps réel), et à
  /// chaque (re)connexion. Renvoie de quoi se désabonner.
  void Function() surCommande(String id, void Function() rappel);

  /// Annule la commande tant que le restaurant ne l'a pas acceptée (US21).
  Future<void> annulerCommande(String id);

  /// Avis sur une commande livrée (US38) : note du restaurant (obligatoire),
  /// note du livreur (facultative), commentaires facultatifs. Une seule fois.
  Future<void> noterCommande(
    String id, {
    required int noteRestaurant,
    String? commentaireRestaurant,
    int? noteLivreur,
    String? commentaireLivreur,
  });

  /// Adresses de livraison du client connecté (US47), la principale d'abord.
  Future<List<AdresseClient>> mesAdresses();
  Future<void> ajouterAdresse({
    required String libelle,
    required String rue,
    required String ville,
    String? complement,
    bool parDefaut = false,
    LatLng? point,
  });
  Future<void> supprimerAdresse(String id);
  Future<void> definirAdresseParDefaut(String id);

  /// Signale un problème sur une commande livrée (US49) ; Mida répond par une notification.
  Future<void> signalerProbleme(String commandeId, {required String motif, String? description});
}

class ServiceMidaSupabase implements ServiceMida {
  ServiceMidaSupabase(this._client);
  final SupabaseClient _client;

  @override
  Future<List<RestaurantCatalogue>> restaurants() async {
    // Les règles d'accès ne montrent déjà que les restaurants validés ;
    // le filtre explicite garde le catalogue juste même pour un admin.
    final lignes = await _client
        .from('restaurants')
        .select('id, nom, ville, description, categorie_id, logo_url, ouvert, temps_preparation_min, '
            'categories_restaurant(nom)')
        .eq('etat', 'actif');
    // Note moyenne et nombre d'avis (vue de la migration US15).
    final notes = await _client.from('notes_restaurants').select('restaurant_id, note, nb_avis');
    final parRestaurant = {for (final n in notes) n['restaurant_id'] as String: n};
    return [
      for (final l in lignes) RestaurantCatalogue.depuis(l, note: parRestaurant[l['id']]),
    ]..sort(comparerRestaurants);
  }

  @override
  Future<List<CategorieRestaurant>> categoriesRestaurant() async {
    final lignes = await _client.from('categories_restaurant').select('id, nom').order('ordre').order('nom');
    return [for (final l in lignes) CategorieRestaurant(id: l['id'] as String, nom: l['nom'] as String)];
  }

  @override
  Future<MenuRestaurant> menu(String restaurantId) async {
    final categories =
        await _client.from('categories_menu').select('id, nom').eq('restaurant_id', restaurantId).order('ordre').order('nom');
    final plats = await _client
        .from('plats')
        .select('id, categorie_id, nom, description, prix, image_url, disponible')
        .eq('restaurant_id', restaurantId)
        .order('nom');
    // 1 = lundi … 7 = dimanche, comme DateTime.weekday
    final horaire = await _client
        .from('horaires')
        .select('ouverture, fermeture, ferme')
        .eq('restaurant_id', restaurantId)
        .eq('jour', DateTime.now().weekday)
        .maybeSingle();
    return MenuRestaurant(
      categories: [for (final c in categories) CategorieMenu(id: c['id'] as String, nom: c['nom'] as String)],
      plats: [for (final p in plats) Plat.depuis(p)],
      horaire: horaire == null ? null : HoraireDuJour.depuis(horaire),
    );
  }

  @override
  Future<double> fraisLivraison() async {
    final p = await _client.from('parametres').select('frais_livraison').eq('id', 1).single();
    return lireNombre(p['frais_livraison']);
  }

  @override
  Future<CommandePassee> passerCommande({
    required String restaurantId,
    required List<LignePanier> lignes,
    required String adresse,
    String? remarque,
    LatLng? point,
  }) async {
    // Fonction de la base (migration US19) : seuls les plats et les quantités sont envoyés.
    final r = await _client.rpc('passer_commande', params: {
      'p_restaurant': restaurantId,
      'p_lignes': [
        for (final l in lignes) {'plat_id': l.plat.id, 'quantite': l.quantite},
      ],
      'p_adresse': adresse,
      'p_remarque': remarque,
      if (point != null) 'p_latitude': point.latitude,
      if (point != null) 'p_longitude': point.longitude,
    });
    return CommandePassee.depuis(Map<String, dynamic>.from(r as Map));
  }

  @override
  Future<CommandeClient> commande(String id) async {
    final l = await _client.from('commandes').select(CommandeClient.colonnes).eq('id', id).single();
    return CommandeClient.depuis(l);
  }

  @override
  Future<List<CommandeClient>> commandesEnCours() async {
    final id = _client.auth.currentUser?.id;
    if (id == null) return const [];
    final lignes = await _client
        .from('commandes')
        .select(CommandeClient.colonnes)
        .eq('client_id', id)
        .inFilter('etat', [for (final e in EtatCommande.values) if (e.enCours) e.code])
        .order('created_at', ascending: false);
    return [for (final l in lignes) CommandeClient.depuis(l)];
  }

  @override
  Future<List<CommandeClient>> mesCommandes() async {
    final id = _client.auth.currentUser?.id;
    if (id == null) return const [];
    // La règle d'accès ne montre déjà que ses commandes ; le filtre garde la liste juste pour un admin.
    final lignes = await _client
        .from('commandes')
        .select(CommandeClient.colonnes)
        .eq('client_id', id)
        .order('created_at', ascending: false)
        .limit(100);
    return [for (final l in lignes) CommandeClient.depuis(l)];
  }

  @override
  void Function() surCommande(String id, void Function() rappel) {
    // Supabase Realtime (publication d'US12) : la règle d'accès des commandes
    // s'applique, le client ne reçoit que les siennes.
    final canal = _client
        .channel('commande-$id')
        .onPostgresChanges(
          event: PostgresChangeEvent.all,
          schema: 'public',
          table: 'commandes',
          filter: PostgresChangeFilter(type: PostgresChangeFilterType.eq, column: 'id', value: id),
          callback: (_) => rappel(),
        )
        // La course de la commande : livreur, puis sa position pendant la livraison (US46).
        .onPostgresChanges(
          event: PostgresChangeEvent.all,
          schema: 'public',
          table: 'livraisons',
          filter: PostgresChangeFilter(type: PostgresChangeFilterType.eq, column: 'commande_id', value: id),
          callback: (_) => rappel(),
        )
        .subscribe((statut, _) {
      if (statut == RealtimeSubscribeStatus.subscribed) rappel();
    });
    return () => _client.removeChannel(canal);
  }

  @override
  Future<void> annulerCommande(String id) async {
    // Fonction de la base (migration US21) : seulement le client, seulement « en attente ».
    await _client.rpc('annuler_commande', params: {'p_commande': id});
  }

  @override
  Future<void> noterCommande(
    String id, {
    required int noteRestaurant,
    String? commentaireRestaurant,
    int? noteLivreur,
    String? commentaireLivreur,
  }) async {
    // Fonction de la base (migration US38) : vérifie que la commande est livrée et pas encore notée.
    await _client.rpc('noter_commande', params: {
      'p_commande': id,
      'p_note_restaurant': noteRestaurant,
      'p_commentaire_restaurant': commentaireRestaurant,
      'p_note_livreur': noteLivreur,
      'p_commentaire_livreur': commentaireLivreur,
    });
  }

  @override
  Future<List<AdresseClient>> mesAdresses() async {
    final id = _client.auth.currentUser?.id;
    if (id == null) return const [];
    final lignes = await _client.from('adresses').select(AdresseClient.colonnes).eq('client_id', id);
    return trierAdresses([for (final l in lignes) AdresseClient.depuis(l)]);
  }

  @override
  Future<void> ajouterAdresse({
    required String libelle,
    required String rue,
    required String ville,
    String? complement,
    bool parDefaut = false,
    LatLng? point,
  }) async {
    final id = _client.auth.currentUser!.id;
    // Une seule adresse principale par client (index unique) : l'ancienne est retirée d'abord.
    if (parDefaut) await _client.from('adresses').update({'par_defaut': false}).eq('client_id', id).eq('par_defaut', true);
    await _client.from('adresses').insert({
      'client_id': id,
      'libelle': libelle.trim(),
      'rue': rue.trim(),
      'ville': ville.trim(),
      'complement': (complement ?? '').trim().isEmpty ? null : complement!.trim(),
      'par_defaut': parDefaut,
      'latitude': point?.latitude,
      'longitude': point?.longitude,
    });
  }

  @override
  Future<void> supprimerAdresse(String id) async {
    await _client.from('adresses').delete().eq('id', id);
  }

  @override
  Future<void> definirAdresseParDefaut(String id) async {
    final client = _client.auth.currentUser!.id;
    await _client.from('adresses').update({'par_defaut': false}).eq('client_id', client).eq('par_defaut', true);
    await _client.from('adresses').update({'par_defaut': true}).eq('id', id);
  }

  @override
  Future<void> signalerProbleme(String commandeId, {required String motif, String? description}) async {
    // La base vérifie (migration US49) : commande livrée depuis moins de 7 jours, une seule réclamation en cours.
    await _client.from('reclamations').insert({
      'commande_id': commandeId,
      'client_id': _client.auth.currentUser!.id,
      'motif': motif,
      'description': (description ?? '').trim().isEmpty ? null : description!.trim(),
    });
  }
}
