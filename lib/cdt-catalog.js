'use strict';

/*
 * Catálogo base de códigos CDT con descripciones resumidas en palabras propias,
 * en español (desc) y en inglés (en) para el reporte en inglés y los reclamos.
 * No reproduce los descriptores oficiales de la ADA. Los códigos son sugerencias:
 * confírmalos siempre con el manual CDT vigente antes de facturar.
 */
const CDT_CATALOG = Object.freeze([
  { code: 'D0120', desc: 'Evaluación oral periódica de paciente establecido', en: 'Periodic oral evaluation, established patient' },
  { code: 'D0140', desc: 'Evaluación oral limitada, enfocada en un problema', en: 'Limited, problem-focused oral evaluation' },
  { code: 'D0150', desc: 'Evaluación oral integral (paciente nuevo o reevaluación completa)', en: 'Comprehensive oral evaluation (new patient or full re-evaluation)' },
  { code: 'D0210', desc: 'Serie radiográfica intraoral completa', en: 'Full-mouth intraoral radiographic series' },
  { code: 'D0220', desc: 'Radiografía periapical, primera imagen', en: 'Periapical radiograph, first image' },
  { code: 'D0230', desc: 'Radiografía periapical, cada imagen adicional', en: 'Periapical radiograph, each additional image' },
  { code: 'D0270', desc: 'Radiografía de aleta de mordida, 1 imagen', en: 'Bitewing radiograph, 1 image' },
  { code: 'D0272', desc: 'Radiografías de aleta de mordida, 2 imágenes', en: 'Bitewing radiographs, 2 images' },
  { code: 'D0274', desc: 'Radiografías de aleta de mordida, 4 imágenes', en: 'Bitewing radiographs, 4 images' },
  { code: 'D0330', desc: 'Radiografía panorámica', en: 'Panoramic radiograph' },
  { code: 'D1110', desc: 'Profilaxis (limpieza) en adulto', en: 'Adult prophylaxis (cleaning)' },
  { code: 'D1120', desc: 'Profilaxis (limpieza) en niño', en: 'Child prophylaxis (cleaning)' },
  { code: 'D1206', desc: 'Aplicación tópica de barniz de flúor', en: 'Topical fluoride varnish application' },
  { code: 'D1351', desc: 'Sellante de fosas y fisuras, por pieza', en: 'Pit and fissure sealant, per tooth' },
  { code: 'D2140', desc: 'Restauración de amalgama, 1 superficie', en: 'Amalgam restoration, 1 surface' },
  { code: 'D2330', desc: 'Resina compuesta anterior, 1 superficie', en: 'Anterior composite resin, 1 surface' },
  { code: 'D2391', desc: 'Resina compuesta posterior, 1 superficie', en: 'Posterior composite resin, 1 surface' },
  { code: 'D2392', desc: 'Resina compuesta posterior, 2 superficies', en: 'Posterior composite resin, 2 surfaces' },
  { code: 'D2393', desc: 'Resina compuesta posterior, 3 superficies', en: 'Posterior composite resin, 3 surfaces' },
  { code: 'D2394', desc: 'Resina compuesta posterior, 4 o más superficies', en: 'Posterior composite resin, 4 or more surfaces' },
  { code: 'D2740', desc: 'Corona de porcelana o cerámica', en: 'Porcelain or ceramic crown' },
  { code: 'D2750', desc: 'Corona de porcelana fundida sobre metal noble alto', en: 'Porcelain fused to high noble metal crown' },
  { code: 'D2950', desc: 'Reconstrucción de muñón, incluye pernos si se requieren', en: 'Core buildup, including any pins when required' },
  { code: 'D3310', desc: 'Tratamiento de conductos en pieza anterior', en: 'Root canal treatment, anterior tooth' },
  { code: 'D3320', desc: 'Tratamiento de conductos en premolar', en: 'Root canal treatment, premolar' },
  { code: 'D3330', desc: 'Tratamiento de conductos en molar', en: 'Root canal treatment, molar' },
  { code: 'D4341', desc: 'Raspado y alisado radicular, 4 o más dientes por cuadrante', en: 'Scaling and root planing, 4 or more teeth per quadrant' },
  { code: 'D4342', desc: 'Raspado y alisado radicular, 1 a 3 dientes por cuadrante', en: 'Scaling and root planing, 1 to 3 teeth per quadrant' },
  { code: 'D4910', desc: 'Mantenimiento periodontal', en: 'Periodontal maintenance' },
  { code: 'D7140', desc: 'Extracción simple de pieza erupcionada o raíz expuesta', en: 'Simple extraction of erupted tooth or exposed root' },
  { code: 'D7210', desc: 'Extracción quirúrgica de pieza erupcionada (colgajo, osteotomía o odontosección)', en: 'Surgical extraction of erupted tooth (flap, bone removal or sectioning)' },
  { code: 'D7240', desc: 'Extracción de pieza retenida totalmente en hueso', en: 'Extraction of completely bony impacted tooth' },
  { code: 'D9110', desc: 'Tratamiento paliativo de urgencia para dolor dental', en: 'Palliative emergency treatment of dental pain' },
  { code: 'D9310', desc: 'Interconsulta con otro profesional', en: 'Consultation with another provider' },
  { code: 'D9944', desc: 'Guarda oclusal rígida, arcada completa', en: 'Hard occlusal guard, full arch' },
]);

const CDT_MAP = Object.freeze(Object.fromEntries(CDT_CATALOG.map((c) => [c.code, c.desc])));
const CDT_MAP_EN = Object.freeze(Object.fromEntries(CDT_CATALOG.map((c) => [c.code, c.en])));

module.exports = { CDT_CATALOG, CDT_MAP, CDT_MAP_EN };
