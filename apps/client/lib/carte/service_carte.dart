import 'package:geolocator/geolocator.dart';
import 'package:latlong2/latlong.dart';

/// Carte et position du téléphone (remplaçable dans les tests).
abstract class ServiceCarte {
  /// Affiche le fond de carte (tuiles téléchargées) ; faux dans les tests.
  bool get tuiles;

  /// Position actuelle du téléphone, après accord du client ; `null` si
  /// la localisation est refusée ou coupée.
  Future<LatLng?> positionActuelle();
}

/// Sans carte ni localisation (tests, ou par défaut).
class ServiceCarteAbsent implements ServiceCarte {
  const ServiceCarteAbsent({this.position});
  final LatLng? position;

  @override
  bool get tuiles => false;

  @override
  Future<LatLng?> positionActuelle() async => position;
}

class ServiceCarteReel implements ServiceCarte {
  const ServiceCarteReel();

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
}

/// Demande l'accord du téléphone si besoin ; vrai si la position est disponible.
Future<bool> localisationAutorisee() async {
  if (!await Geolocator.isLocationServiceEnabled()) return false;
  var droit = await Geolocator.checkPermission();
  if (droit == LocationPermission.denied) droit = await Geolocator.requestPermission();
  return droit == LocationPermission.whileInUse || droit == LocationPermission.always;
}
