import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:latlong2/latlong.dart';
import 'package:mida_client/carte/carte_mida.dart';
import 'package:mida_client/carte/geo.dart';
import 'package:mida_client/carte/service_carte.dart';
import 'package:mida_client/donnees/format.dart';
import 'package:mida_client/donnees/modeles.dart';
import 'package:mida_client/pages/adresses_page.dart';
import 'package:mida_client/pages/panier_page.dart';
import 'package:mida_client/pages/suivi_page.dart';
import 'package:mida_client/panier/panier.dart';

import 'faux_service_auth.dart';
import 'faux_service_mida.dart';
import 'outils.dart';

const chezMoi = LatLng(36.8782, 10.3247); // La Marsa
const restaurant = LatLng(36.8550, 10.3300);
const livreur = LatLng(36.8700, 10.3000); // ~2,4 km de chez moi

final zitouna = catalogueTest.firstWhere((r) => r.id == 'r1');
final agneau = menuTest.plats.firstWhere((p) => p.id == 'p1');

/// Commande de test pendant la course : [etatLivraison] « acceptee » ou « recuperee ».
CommandeClient enCourse({
  String etatLivraison = 'recuperee',
  LatLng? position = livreur,
  DateTime? positionLe,
  LatLng? point = chezMoi,
}) =>
    CommandeClient(
      id: 'cmd1',
      numero: 1047,
      etat: etatLivraison == 'recuperee' ? EtatCommande.enLivraison : EtatCommande.prete,
      restaurantNom: 'Dar Zitouna',
      adresse: '12, rue du Jasmin, La Marsa',
      sousTotal: 23,
      fraisLivraison: 2.5,
      total: 25.5,
      creeeLe: DateTime(2026, 11, 29, 12),
      accepteeLe: DateTime(2026, 11, 29, 12, 2),
      livreurNom: 'Youssef Trabelsi',
      point: point,
      restaurantPoint: restaurant,
      etatLivraison: etatLivraison,
      positionLivreur: position,
      positionLe: positionLe ?? DateTime(2026, 11, 29, 12, 30),
    );

Future<void> afficherSuivi(WidgetTester tester, CommandeClient c, DateTime maintenant) => ouvrirPage(
      tester,
      Scaffold(body: ListView(children: [SuiviLivreur(commande: c, maintenant: maintenant)])),
    );

void main() {
  group('lecture des positions', () {
    test('commande : point de livraison, restaurant, course et position du livreur', () {
      final c = CommandeClient.depuis({
        'id': 'x',
        'numero': 1050,
        'etat': 'en_livraison',
        'adresse_livraison': '12, rue du Jasmin',
        'latitude': 36.8782,
        'longitude': 10.3247,
        'sous_total': '20.000',
        'frais_livraison': '2.500',
        'total': '22.500',
        'created_at': '2026-11-29T11:00:00Z',
        'restaurants': {'nom': 'Dar Zitouna', 'latitude': 36.855, 'longitude': 10.33},
        'livraisons': {
          'etat': 'recuperee',
          'livreur_latitude': 36.87,
          'livreur_longitude': 10.3,
          'position_maj_le': '2026-11-29T11:30:00Z',
          'livreurs': {'profiles': {'nom': 'Youssef Trabelsi'}},
        },
      });
      expect(c.point, chezMoi);
      expect(c.restaurantPoint, restaurant);
      expect(c.positionLivreur, livreur);
      expect(c.positionLe, DateTime.utc(2026, 11, 29, 11, 30));
      expect((c.livreurEnRoute, c.versLeClient), (true, true));
    });

    test('après la livraison, plus de suivi (la base efface la position)', () {
      final c = CommandeClient.depuis({
        'id': 'x',
        'numero': 1050,
        'etat': 'livree',
        'adresse_livraison': '12, rue du Jasmin',
        'sous_total': 20,
        'frais_livraison': 2.5,
        'total': 22.5,
        'created_at': '2026-11-29T11:00:00Z',
        'livraisons': [
          {'etat': 'livree', 'livreur_latitude': null, 'livreur_longitude': null, 'position_maj_le': null},
        ],
      });
      expect((c.livreurEnRoute, c.positionLivreur, c.point), (false, null, null));
    });

    test('adresse enregistrée avec ou sans point', () {
      final base = {'id': 'a', 'libelle': 'Maison', 'rue': '12, rue du Jasmin', 'ville': 'La Marsa', 'par_defaut': true};
      expect(AdresseClient.depuis({...base, 'latitude': 36.8782, 'longitude': 10.3247}).point, chezMoi);
      expect(AdresseClient.depuis(base).point, isNull);
    });
  });

  group('US46 · position du livreur', () {
    testWidgets('en route vers le client : distance, heure d\'arrivée estimée et carte', (tester) async {
      await afficherSuivi(tester, enCourse(), DateTime(2026, 11, 29, 12, 31));
      final distance = formaterDistance(distanceMetres(livreur, chezMoi));
      expect(find.text('Youssef est à $distance'), findsOneWidget);
      final arrivee = DateTime(2026, 11, 29, 12, 31).add(dureeEstimee(livreur, chezMoi));
      expect(find.text('Arrivée estimée vers ${formaterHeure(arrivee)}'), findsOneWidget);
      expect(find.byType(CarteMida), findsOneWidget);
      expect(find.textContaining('Dernière position'), findsNothing);
    });

    testWidgets('au restaurant d\'abord ; sans position, un message d\'attente et pas de carte', (tester) async {
      await afficherSuivi(tester, enCourse(etatLivraison: 'acceptee'), DateTime(2026, 11, 29, 12, 31));
      expect(find.text('Youssef se rend au restaurant'), findsOneWidget);
      expect(find.textContaining('du restaurant'), findsOneWidget);

      await afficherSuivi(tester, enCourse(etatLivraison: 'acceptee', position: null), DateTime(2026, 11, 29, 12, 31));
      expect(find.text('Youssef va chercher votre commande'), findsOneWidget);
      expect(find.text('Sa position apparaîtra ici dès qu\'il la partagera.'), findsOneWidget);
      expect(find.byType(CarteMida), findsNothing);
    });

    testWidgets('position ancienne signalée ; sans point de livraison, pas d\'heure estimée', (tester) async {
      await afficherSuivi(tester, enCourse(point: null), DateTime(2026, 11, 29, 12, 35));
      expect(find.text('Youssef est en route vers vous'), findsOneWidget);
      expect(find.textContaining('Arrivée estimée'), findsNothing);
      expect(find.text('Dernière position reçue il y a 5 min'), findsOneWidget);
    });

    testWidgets('suivi de la commande : la position se met à jour en temps réel, disparaît à la livraison',
        (tester) async {
      final mida = FauxServiceMida();
      mida.suivies['cmd1'] = enCourse(positionLe: DateTime.now());
      await ouvrirPage(tester, const SuiviPage(commandeId: 'cmd1'), mida: mida);
      expect(find.byType(SuiviLivreur), findsOneWidget);
      expect(find.text('Youssef est à ${formaterDistance(distanceMetres(livreur, chezMoi))}'), findsOneWidget);

      const plusPres = LatLng(36.8770, 10.3200);
      mida.simulerChangement(enCourse(position: plusPres, positionLe: DateTime.now()));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pumpAndSettle();
      expect(find.text('Youssef est à ${formaterDistance(distanceMetres(plusPres, chezMoi))}'), findsOneWidget);

      mida.simulerChangement(avecEtat(mida.suivies['cmd1']!, EtatCommande.livree, livreeLe: DateTime.now()));
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pumpAndSettle();
      expect(find.byType(SuiviLivreur), findsNothing);
    });
  });

  group('US41 · point de livraison choisi sur la carte', () {
    testWidgets('dans le panier : placé sur la position du téléphone, envoyé avec la commande', (tester) async {
      final mida = FauxServiceMida();
      final panier = Panier()..ajouter(zitouna, agneau);
      await ouvrirPage(tester, const PanierPage(),
          mida: mida, panier: panier, auth: FauxServiceAuth(connecte: true),
          carte: const ServiceCarteAbsent(position: chezMoi));
      await tester.enterText(find.widgetWithText(TextFormField, 'Adresse de livraison'), '12, rue du Jasmin, La Marsa');
      expect(find.text('Point exact sur la carte'), findsOneWidget);
      await defilerJusqua(tester, find.text('Placer'));
      await tester.tap(find.text('Placer'));
      await tester.pumpAndSettle();
      expect(find.text('Point de livraison'), findsOneWidget);
      await tester.tap(find.text('Valider ce point'));
      await tester.pumpAndSettle();
      expect(find.text('Point placé sur la carte'), findsOneWidget);
      expect(panier.point, chezMoi);

      final bouton = find.textContaining('Commander');
      await defilerJusqua(tester, bouton);
      await tester.ensureVisible(bouton);
      await tester.pumpAndSettle();
      await tester.tap(bouton);
      await tester.pumpAndSettle();
      expect(mida.commandes.single['point'], chezMoi);
    });

    testWidgets('une adresse enregistrée avec son point le reprend ; le point peut être retiré', (tester) async {
      final mida = FauxServiceMida()
        ..adresses = const [
          AdresseClient(id: 'a1', libelle: 'Maison', rue: '12, rue du Jasmin', ville: 'La Marsa', parDefaut: true, point: chezMoi),
          AdresseClient(id: 'a2', libelle: 'Travail', rue: 'Les Berges du Lac', ville: 'Tunis'),
        ];
      final panier = Panier()..ajouter(zitouna, agneau);
      await ouvrirPage(tester, const PanierPage(), mida: mida, panier: panier, auth: FauxServiceAuth(connecte: true));
      expect(panier.point, chezMoi); // adresse principale
      await defilerJusqua(tester, find.text('Travail'));
      await tester.tap(find.text('Travail'));
      await tester.pumpAndSettle();
      expect(panier.point, isNull);
      await tester.tap(find.text('Maison'));
      await tester.pumpAndSettle();
      expect(panier.point, chezMoi);
      await tester.tap(find.byTooltip('Retirer le point'));
      await tester.pumpAndSettle();
      expect(panier.point, isNull);
      expect(find.text('Point exact sur la carte'), findsOneWidget);
    });

    testWidgets('nouvelle adresse : le point placé est enregistré', (tester) async {
      final mida = FauxServiceMida();
      await ouvrirPage(tester, const NouvelleAdressePage(premiere: true),
          mida: mida, carte: const ServiceCarteAbsent(position: chezMoi));
      await tester.enterText(find.widgetWithText(TextFormField, 'Rue et numéro'), '12, rue du Jasmin');
      await tester.enterText(find.widgetWithText(TextFormField, 'Ville'), 'La Marsa');
      await defilerJusqua(tester, find.text('Placer'));
      await tester.tap(find.text('Placer'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Valider ce point'));
      await tester.pumpAndSettle();
      final bouton = find.text('Enregistrer l\'adresse');
      await defilerJusqua(tester, bouton);
      await tester.tap(bouton);
      await tester.pumpAndSettle();
      expect(mida.adresses.single.point, chezMoi);
    });
  });
}
