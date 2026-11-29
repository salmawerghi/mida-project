import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:latlong2/latlong.dart';
import 'package:mida_livreur/carte/carte_mida.dart';
import 'package:mida_livreur/carte/geo.dart';
import 'package:mida_livreur/carte/partage_position.dart';
import 'package:mida_livreur/carte/service_carte.dart';
import 'package:mida_livreur/donnees/modeles.dart';
import 'package:mida_livreur/pages/course_page.dart';

import 'faux_services.dart';

const zitouna = LatLng(36.8782, 10.3247);
const client = LatLng(36.8625, 10.1956);
const livreur = LatLng(36.8700, 10.3000);

/// Fausse carte : positions envoyées à la main, itinéraire fixe, navigation enregistrée.
class FausseCarte implements ServiceCarte {
  final positions = StreamController<LatLng>.broadcast();
  final trajets = <List<LatLng>>[];
  final navigations = <String>[];
  bool refuse = false;

  @override
  bool get tuiles => false;

  @override
  Future<LatLng?> positionActuelle() async => null;

  @override
  Stream<LatLng> suivrePosition() => refuse ? const Stream.empty() : positions.stream;

  @override
  Future<Itineraire?> itineraire(List<LatLng> points) async {
    trajets.add(points);
    return Itineraire(
      trace: points,
      etapes: [
        for (var i = 1; i < points.length; i++) (metres: 2400.0 * i, duree: Duration(minutes: 8 * i)),
      ],
    );
  }

  @override
  Future<bool> ouvrirNavigation({LatLng? destination, String? adresse}) async {
    navigations.add(destination != null ? '${destination.latitude},${destination.longitude}' : 'adresse:$adresse');
    return true;
  }
}

final courseAcceptee = copie(
  Course(
    id: 'l1',
    etat: EtatCourse.acceptee,
    gain: 2,
    numero: 1044,
    etatCommande: 'prete',
    restaurantNom: 'Dar Zitouna',
    restaurantAdresse: '34, avenue Habib Bourguiba, La Marsa',
    restaurantPoint: zitouna,
    adresseClient: '4, rue des Orangers, Ariana',
    clientPoint: client,
    total: 50.5,
    paiementMode: 'carte',
    paiementEtat: 'paye',
  ),
);

void main() {
  group('calculs', () {
    test('distances et durées affichées', () {
      expect(formaterDistance(843), '840 m');
      expect(formaterDistance(4), '10 m');
      expect(formaterDistance(1250), '1,3 km');
      expect(formaterDistance(12400), '12 km');
      expect(formaterDuree(const Duration(seconds: 20)), '1 min');
      expect(formaterDuree(const Duration(minutes: 12)), '12 min');
      expect(formaterDuree(const Duration(minutes: 65)), '1 h 05');
      // La Marsa → Ariana : ~12 km à vol d'oiseau, ~16 km de rues à 20 km/h
      final d = dureeEstimee(zitouna, client);
      expect(d.inMinutes, inInclusiveRange(40, 55));
      expect(distanceMetres(zitouna, client), inInclusiveRange(11500, 12500));
    });

    test('point lu dans la base : nombre, texte ou absent', () {
      expect(pointDepuis(36.8, 10.2), const LatLng(36.8, 10.2));
      expect(pointDepuis('36.8', '10.2'), const LatLng(36.8, 10.2));
      expect(pointDepuis(null, 10.2), isNull);
    });

    test('la position est envoyée au plus toutes les 10 s, si le livreur a bougé ou après 1 min', () {
      final t0 = DateTime(2026, 11, 29, 12);
      const loin = LatLng(36.8705, 10.3000); // ~55 m plus loin
      const proche = LatLng(36.87005, 10.3000); // ~5 m
      expect(doitPartager(position: livreur, maintenant: t0), isTrue);
      bool apres(LatLng p, int secondes) => doitPartager(
          position: p, dernierEnvoi: livreur, envoyeLe: t0, maintenant: t0.add(Duration(seconds: secondes)));
      expect(apres(loin, 5), isFalse);
      expect(apres(loin, 12), isTrue);
      expect(apres(proche, 30), isFalse);
      expect(apres(proche, 61), isTrue);
    });

    test('itinéraire lu dans la réponse OSRM', () {
      final it = Itineraire.depuisOsrm({
        'code': 'Ok',
        'routes': [
          {
            'geometry': {
              'coordinates': [
                [10.30, 36.87],
                [10.31, 36.875],
                [10.3247, 36.8782],
              ],
            },
            'legs': [
              {'distance': 2410.5, 'duration': 480.2},
              {'distance': 15000, 'duration': 1500},
            ],
          },
        ],
      })!;
      expect(it.trace.first, const LatLng(36.87, 10.30));
      expect(it.trace, hasLength(3));
      expect(it.etapes.first.metres, 2410.5);
      expect(it.etapes.first.duree, const Duration(seconds: 480));
      expect(it.etapes, hasLength(2));
      expect(Itineraire.depuisOsrm({'code': 'NoRoute'}), isNull);
    });

    test('la course lue dans Supabase garde les positions du restaurant et du client', () {
      final c = Course.depuis({
        'id': 'l9',
        'etat': 'acceptee',
        'gain_livreur': 2,
        'commandes': {
          'numero': 1050,
          'etat': 'prete',
          'adresse_livraison': '4, rue des Orangers, Ariana',
          'latitude': 36.8625,
          'longitude': 10.1956,
          'total': 20,
          'restaurants': {'nom': 'Dar Zitouna', 'adresse': 'Av. Bourguiba', 'ville': 'La Marsa', 'latitude': 36.8782, 'longitude': 10.3247},
        },
      });
      expect(c.clientPoint, client);
      expect(c.restaurantPoint, zitouna);
    });
  });

  group('US41 · itinéraire du livreur', () {
    testWidgets('étape 1 : trajet vers le restaurant puis le client, navigation vers le restaurant', (tester) async {
      final carte = FausseCarte();
      final service = FauxServiceLivreur(proposees: [courseAcceptee]);
      await ouvrirPage(tester, const CoursePage(courseId: 'l1'), livreur: service, carte: carte);
      expect(find.text('Recherche de votre position…'), findsOneWidget);
      expect(find.byType(CarteMida), findsOneWidget); // restaurant et client déjà placés

      carte.positions.add(livreur);
      await tester.pumpAndSettle();
      expect(carte.trajets.last, [livreur, zitouna, client]);
      expect(find.text('Restaurant à 2,4 km · environ 8 min'), findsOneWidget);
      expect(find.text('Votre position est partagée avec le client jusqu\'à la livraison.'), findsOneWidget);

      await appuyer(tester, find.text('Itinéraire vers le restaurant'));
      expect(carte.navigations, ['${zitouna.latitude},${zitouna.longitude}']);
    });

    testWidgets('étape 2 : trajet vers le client ; sans point du client, l\'adresse sert à la navigation', (tester) async {
      final carte = FausseCarte();
      final service = FauxServiceLivreur(proposees: [copie(courseAcceptee, etat: EtatCourse.recuperee)]);
      await ouvrirPage(tester, const CoursePage(courseId: 'l1'), livreur: service, carte: carte);
      carte.positions.add(livreur);
      await tester.pumpAndSettle();
      expect(carte.trajets.last, [livreur, client]);
      expect(find.text('Client à 2,4 km · environ 8 min'), findsOneWidget);
    });

    testWidgets('sans point du client, l\'adresse sert à la navigation', (tester) async {
      final sansPoint = Course(
        id: 'l2',
        etat: EtatCourse.recuperee,
        gain: 2,
        numero: 1045,
        etatCommande: 'en_livraison',
        restaurantNom: 'El Kanoun',
        restaurantAdresse: 'Rue de la Plage, Gammarth',
        adresseClient: '27, avenue de Paris, Tunis',
        total: 25.5,
        paiementMode: 'carte',
        paiementEtat: 'paye',
      );
      final carte2 = FausseCarte();
      await ouvrirPage(tester, const CoursePage(courseId: 'l2'),
          livreur: FauxServiceLivreur(proposees: [sansPoint]), carte: carte2);
      expect(find.text('Le client n\'a pas placé son point sur la carte : suivez son adresse.'), findsOneWidget);
      await appuyer(tester, find.text('Itinéraire vers le client'));
      expect(carte2.navigations, ['adresse:27, avenue de Paris, Tunis']);
    });

    testWidgets('localisation refusée : message et bouton pour l\'activer', (tester) async {
      final carte = FausseCarte()..refuse = true;
      await ouvrirPage(tester, const CoursePage(courseId: 'l1'),
          livreur: FauxServiceLivreur(proposees: [courseAcceptee]), carte: carte);
      expect(find.text('Votre position n\'est pas disponible.'), findsOneWidget);
      expect(find.text('Activer la localisation'), findsOneWidget);
      carte.refuse = false;
      await appuyer(tester, find.text('Activer la localisation'));
      carte.positions.add(livreur);
      await tester.pumpAndSettle();
      expect(find.text('Restaurant à 2,4 km · environ 8 min'), findsOneWidget);
    });
  });

  group('US46 · position partagée pendant la course seulement', () {
    testWidgets('la position est envoyée pendant la course, plus après la livraison ni hors de la page', (tester) async {
      final carte = FausseCarte();
      final service = FauxServiceLivreur(proposees: [copie(courseAcceptee, etat: EtatCourse.recuperee)]);
      await ouvrirPage(tester, const CoursePage(courseId: 'l1'), livreur: service, carte: carte);
      carte.positions.add(livreur);
      await tester.pumpAndSettle();
      expect(service.positions, [livreur]);
      carte.positions.add(const LatLng(36.869, 10.29)); // moins de 10 s après : pas renvoyée
      await tester.pumpAndSettle();
      expect(service.positions, hasLength(1));

      await appuyer(tester, find.text('Confirmer la livraison'));
      expect(find.text('Livraison confirmée'), findsOneWidget);
      expect(carte.positions.hasListener, isFalse);
    });

    testWidgets('une course pas encore acceptée ne partage rien', (tester) async {
      final carte = FausseCarte();
      final service = FauxServiceLivreur(proposees: [copie(courseAcceptee, etat: EtatCourse.livree)]);
      await ouvrirPage(tester, const CoursePage(courseId: 'l1'), livreur: service, carte: carte);
      expect(carte.positions.hasListener, isFalse);
      expect(find.byType(CarteMida), findsNothing);
    });
  });
}
