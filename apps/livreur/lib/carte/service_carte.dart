import 'dart:convert';

import 'package:geolocator/geolocator.dart';
import 'package:http/http.dart' as http;
import 'package:latlong2/latlong.dart';
import 'package:url_launcher/url_launcher.dart';

/// Une étape d'un itinéraire : distance et durée par la route.
typedef EtapeItineraire = ({double metres, Duration duree});

/// Itinéraire par les rues (US41) : le tracé et chaque étape (vers le
/// restaurant, puis vers le client).
class Itineraire {
  const Itineraire({required this.trace, required this.etapes});
  final List<LatLng> trace;
  final List<EtapeItineraire> etapes;

  /// Réponse du service OSRM (`/route/v1/driving/…?geometries=geojson`).
  static Itineraire? depuisOsrm(Map<String, dynamic> json) {
    if (json['code'] != 'Ok') return null;
    final routes = json['routes'] as List?;
    if (routes == null || routes.isEmpty) return null;
    final route = routes.first as Map;
    final coordonnees = (route['geometry'] as Map?)?['coordinates'] as List? ?? const [];
    return Itineraire(
      // GeoJSON : [longitude, latitude]
      trace: [for (final c in coordonnees) LatLng((c[1] as num).toDouble(), (c[0] as num).toDouble())],
      etapes: [
        for (final e in (route['legs'] as List? ?? const []))
          (
            metres: (e['distance'] as num).toDouble(),
            duree: Duration(seconds: (e['duration'] as num).round()),
          ),
      ],
    );
  }
}

/// Carte, position du téléphone et itinéraires (remplaçable dans les tests).
abstract class ServiceCarte {
  /// Affiche le fond de carte (tuiles téléchargées) ; faux dans les tests.
  bool get tuiles;

  /// Position actuelle, après accord du livreur ; `null` si refusée ou coupée.
  Future<LatLng?> positionActuelle();

  /// Positions successives du téléphone (vide si la localisation est refusée).
  Stream<LatLng> suivrePosition();

  /// Itinéraire passant par [points] dans l'ordre ; `null` sans réseau.
  Future<Itineraire?> itineraire(List<LatLng> points);

  /// Ouvre la navigation (Google Maps) vers le point, ou à défaut vers l'adresse.
  Future<bool> ouvrirNavigation({LatLng? destination, String? adresse});
}

/// Sans carte ni localisation (tests, ou par défaut).
class ServiceCarteAbsent implements ServiceCarte {
  const ServiceCarteAbsent();

  @override
  bool get tuiles => false;

  @override
  Future<LatLng?> positionActuelle() async => null;

  @override
  Stream<LatLng> suivrePosition() => const Stream.empty();

  @override
  Future<Itineraire?> itineraire(List<LatLng> points) async => null;

  @override
  Future<bool> ouvrirNavigation({LatLng? destination, String? adresse}) async => false;
}

class ServiceCarteReel implements ServiceCarte {
  ServiceCarteReel({http.Client? http}) : _http = http ?? _clientHttp;
  static final _clientHttp = http.Client();
  final http.Client _http;

  @override
  bool get tuiles => true;

  @override
  Future<LatLng?> positionActuelle() async {
    try {
      if (!await localisationAutorisee()) return null;
      final p = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, timeLimit: Duration(seconds: 15)),
      );
      return LatLng(p.latitude, p.longitude);
    } catch (_) {
      final p = await Geolocator.getLastKnownPosition();
      return p == null ? null : LatLng(p.latitude, p.longitude);
    }
  }

  @override
  Stream<LatLng> suivrePosition() async* {
    if (!await localisationAutorisee()) return;
    final derniere = await Geolocator.getLastKnownPosition();
    if (derniere != null) yield LatLng(derniere.latitude, derniere.longitude);
    yield* Geolocator.getPositionStream(
      locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, distanceFilter: 15),
    ).map((p) => LatLng(p.latitude, p.longitude)).handleError((Object _) {});
  }

  @override
  Future<Itineraire?> itineraire(List<LatLng> points) async {
    if (points.length < 2) return null;
    // Serveur public d'OSRM (OpenStreetMap), gratuit et sans clé.
    final chemin = points.map((p) => '${p.longitude.toStringAsFixed(6)},${p.latitude.toStringAsFixed(6)}').join(';');
    final url = Uri.https('router.project-osrm.org', '/route/v1/driving/$chemin', {
      'overview': 'full',
      'geometries': 'geojson',
    });
    try {
      final r = await _http.get(url, headers: {'User-Agent': 'MidaLivreur/0.1'}).timeout(const Duration(seconds: 10));
      if (r.statusCode != 200) return null;
      return Itineraire.depuisOsrm(jsonDecode(r.body) as Map<String, dynamic>);
    } catch (_) {
      return null;
    }
  }

  @override
  Future<bool> ouvrirNavigation({LatLng? destination, String? adresse}) async {
    final cible = destination != null
        ? '${destination.latitude},${destination.longitude}'
        : (adresse ?? '').trim();
    if (cible.isEmpty) return false;
    final url = Uri.https('www.google.com', '/maps/dir/', {'api': '1', 'destination': cible, 'travelmode': 'driving'});
    try {
      return await launchUrl(url, mode: LaunchMode.externalApplication);
    } catch (_) {
      return false;
    }
  }
}

/// Demande l'accord du téléphone si besoin ; vrai si la position est disponible.
Future<bool> localisationAutorisee() async {
  if (!await Geolocator.isLocationServiceEnabled()) return false;
  var droit = await Geolocator.checkPermission();
  if (droit == LocationPermission.denied) droit = await Geolocator.requestPermission();
  return droit == LocationPermission.whileInUse || droit == LocationPermission.always;
}
