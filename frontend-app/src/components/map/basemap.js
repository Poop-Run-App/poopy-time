import React, { useEffect } from 'react';
import { AttributionControl, useMap } from 'react-leaflet';
import L from 'leaflet';
import '@maplibre/maplibre-gl-leaflet';
import 'leaflet/dist/leaflet.css';
import 'maplibre-gl/dist/maplibre-gl.css';
import './map.css';

// OpenFreeMap vector styles: free, no API key. Others: 'bright', 'positron'.
const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const ATTRIBUTION = '<a href="https://openfreemap.org">OpenFreeMap</a>'
  + ' &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a>'
  + ' Data from <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

function VectorTiles() {
  const map = useMap();
  useEffect(() => {
    const layer = L.maplibreGL({ style: STYLE_URL, attribution: ATTRIBUTION }).addTo(map);
    return () => { map.removeLayer(layer); };
  }, [map]);
  return null;
}

export default function Basemap() {
  return (
    <>
      {/* The map data comes from OpenStreetMap via OpenFreeMap, whose licences require this credit */}
      <AttributionControl position="topright" prefix={false} />
      <VectorTiles />
    </>
  );
}
