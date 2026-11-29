import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:latlong2/latlong.dart';

import '../dependances.dart';
import '../theme.dart';
import 'geo.dart';

/// Fond de carte : OpenStreetMap (gratuit, sans clé ; CARTO demande désormais une clé).
const urlTuiles = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

/// Couche des tuiles (absente dans les tests : pas de réseau).
List<Widget> couchesFond(BuildContext context) {
  if (!Dependances.of(context).carte.tuiles) return const [];
  return [
    TileLayer(
      urlTemplate: urlTuiles,
      // OpenStreetMap demande d'identifier l'application qui télécharge les tuiles.
      userAgentPackageName: 'tn.mida.mida_livreur',
      maxZoom: 19,
    ),
  ];
}

const attribution = SimpleAttributionWidget(source: Text('© OpenStreetMap'));

enum TypeRepere {
  livreur(Icons.delivery_dining_rounded, Couleurs.bleu, 'Livreur'),
  restaurant(Icons.restaurant_rounded, Couleurs.harissa, 'Restaurant'),
  client(Icons.home_rounded, Couleurs.nuit, 'Client');

  const TypeRepere(this.icone, this.couleur, this.libelle);
  final IconData icone;
  final Color couleur;
  final String libelle;
}

/// Un point affiché sur la carte : le livreur, le restaurant ou le client.
class Repere {
  const Repere(this.point, this.type);
  final LatLng point;
  final TypeRepere type;
}

/// Carte d'une course : repères, trajet éventuel ; le cadrage suit les
/// repères tant que l'utilisateur n'a pas déplacé la carte lui-même.
class CarteMida extends StatefulWidget {
  const CarteMida({
    super.key,
    required this.reperes,
    this.trace = const [],
    this.hauteur = 230,
    required this.description,
  });

  final List<Repere> reperes;

  /// Trajet tracé (itinéraire par les rues), vide si inconnu.
  final List<LatLng> trace;
  final double hauteur;

  /// Ce que montre la carte, lu par le lecteur d'écran.
  final String description;

  @override
  State<CarteMida> createState() => _CarteMidaState();
}

class _CarteMidaState extends State<CarteMida> {
  final _controleur = MapController();
  bool _prete = false;
  bool _deplaceeALaMain = false;

  List<LatLng> get _points => [for (final r in widget.reperes) r.point, ...widget.trace];

  CameraFit? get _cadrage {
    final p = _points;
    if (p.length < 2) return null;
    return CameraFit.coordinates(coordinates: p, padding: const EdgeInsets.all(42), maxZoom: 17);
  }

  @override
  void didUpdateWidget(CarteMida ancien) {
    super.didUpdateWidget(ancien);
    if (!_prete || _deplaceeALaMain) return;
    final cadrage = _cadrage;
    if (cadrage != null) {
      _controleur.fitCamera(cadrage);
    } else if (_points.isNotEmpty) {
      _controleur.move(_points.first, _controleur.camera.zoom);
    }
  }

  void _recentrer() {
    setState(() => _deplaceeALaMain = false);
    final cadrage = _cadrage;
    if (cadrage != null) {
      _controleur.fitCamera(cadrage);
    } else if (_points.isNotEmpty) {
      _controleur.move(_points.first, 15);
    }
  }

  @override
  Widget build(BuildContext context) {
    final points = _points;
    return Semantics(
      container: true,
      label: widget.description,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(20),
        child: SizedBox(
          height: widget.hauteur,
          child: Stack(children: [
            ExcludeSemantics(
              child: FlutterMap(
                mapController: _controleur,
                options: MapOptions(
                  backgroundColor: const Color(0xFFE9EEF5),
                  initialCenter: points.isEmpty ? centreTunis : points.first,
                  initialZoom: 15,
                  initialCameraFit: _cadrage,
                  onMapReady: () => _prete = true,
                  onPositionChanged: (_, geste) {
                    if (geste && !_deplaceeALaMain) setState(() => _deplaceeALaMain = true);
                  },
                  interactionOptions: const InteractionOptions(
                    flags: InteractiveFlag.all & ~InteractiveFlag.rotate,
                  ),
                ),
                children: [
                  ...couchesFond(context),
                  if (widget.trace.length >= 2)
                    PolylineLayer(polylines: [
                      Polyline(
                        points: widget.trace,
                        strokeWidth: 5,
                        color: Couleurs.bleu,
                        borderStrokeWidth: 2,
                        borderColor: Colors.white,
                      ),
                    ]),
                  MarkerLayer(markers: [
                    for (final r in widget.reperes)
                      Marker(
                        point: r.point,
                        width: 40,
                        height: 40,
                        child: _Pastille(type: r.type),
                      ),
                  ]),
                  if (Dependances.of(context).carte.tuiles) attribution,
                ],
              ),
            ),
            if (_deplaceeALaMain)
              Positioned(
                top: 8,
                right: 8,
                child: Material(
                  color: Colors.white,
                  shape: const CircleBorder(),
                  elevation: 2,
                  child: IconButton(
                    tooltip: 'Recentrer la carte',
                    onPressed: _recentrer,
                    icon: const Icon(Icons.center_focus_strong_rounded, color: Couleurs.nuit),
                  ),
                ),
              ),
          ]),
        ),
      ),
    );
  }
}

class _Pastille extends StatelessWidget {
  const _Pastille({required this.type});
  final TypeRepere type;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: type.couleur,
        shape: BoxShape.circle,
        border: Border.all(color: Colors.white, width: 3),
        boxShadow: const [BoxShadow(color: Color(0x55000000), blurRadius: 6, offset: Offset(0, 2))],
      ),
      child: Center(child: Icon(type.icone, color: Colors.white, size: 20)),
    );
  }
}

/// Légende sous la carte : « ● Livreur  ● Restaurant  ● Client ».
class LegendeCarte extends StatelessWidget {
  const LegendeCarte({super.key, required this.types});
  final List<TypeRepere> types;

  @override
  Widget build(BuildContext context) {
    return ExcludeSemantics(
      child: Wrap(spacing: 14, runSpacing: 4, children: [
        for (final t in types)
          Row(mainAxisSize: MainAxisSize.min, children: [
            Icon(Icons.circle, size: 12, color: t.couleur),
            const SizedBox(width: 4),
            Text(t.libelle, style: const TextStyle(fontSize: 12, color: Couleurs.texteDoux)),
          ]),
      ]),
    );
  }
}
