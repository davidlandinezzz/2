'use strict';

/*
 * Catálogo base de códigos CDT con descripciones resumidas en palabras propias.
 * No reproduce los descriptores oficiales de la ADA. Los códigos son sugerencias:
 * confírmalos siempre con el manual CDT vigente antes de facturar.
 */
const CDT_CATALOG = Object.freeze([
  { code: 'D0120', desc: 'Evaluación oral periódica de paciente establecido' },
  { code: 'D0140', desc: 'Evaluación oral limitada, enfocada en un problema' },
  { code: 'D0150', desc: 'Evaluación oral integral (paciente nuevo o reevaluación completa)' },
  { code: 'D0210', desc: 'Serie radiográfica intraoral completa' },
  { code: 'D0220', desc: 'Radiografía periapical, primera imagen' },
  { code: 'D0230', desc: 'Radiografía periapical, cada imagen adicional' },
  { code: 'D0270', desc: 'Radiografía de aleta de mordida, 1 imagen' },
  { code: 'D0272', desc: 'Radiografías de aleta de mordida, 2 imágenes' },
  { code: 'D0274', desc: 'Radiografías de aleta de mordida, 4 imágenes' },
  { code: 'D0330', desc: 'Radiografía panorámica' },
  { code: 'D1110', desc: 'Profilaxis (limpieza) en adulto' },
  { code: 'D1120', desc: 'Profilaxis (limpieza) en niño' },
  { code: 'D1206', desc: 'Aplicación tópica de barniz de flúor' },
  { code: 'D1351', desc: 'Sellante de fosas y fisuras, por pieza' },
  { code: 'D2140', desc: 'Restauración de amalgama, 1 superficie' },
  { code: 'D2330', desc: 'Resina compuesta anterior, 1 superficie' },
  { code: 'D2391', desc: 'Resina compuesta posterior, 1 superficie' },
  { code: 'D2392', desc: 'Resina compuesta posterior, 2 superficies' },
  { code: 'D2393', desc: 'Resina compuesta posterior, 3 superficies' },
  { code: 'D2394', desc: 'Resina compuesta posterior, 4 o más superficies' },
  { code: 'D2740', desc: 'Corona de porcelana o cerámica' },
  { code: 'D2750', desc: 'Corona de porcelana fundida sobre metal noble alto' },
  { code: 'D2950', desc: 'Reconstrucción de muñón, incluye pernos si se requieren' },
  { code: 'D3310', desc: 'Tratamiento de conductos en pieza anterior' },
  { code: 'D3320', desc: 'Tratamiento de conductos en premolar' },
  { code: 'D3330', desc: 'Tratamiento de conductos en molar' },
  { code: 'D4341', desc: 'Raspado y alisado radicular, 4 o más dientes por cuadrante' },
  { code: 'D4342', desc: 'Raspado y alisado radicular, 1 a 3 dientes por cuadrante' },
  { code: 'D4910', desc: 'Mantenimiento periodontal' },
  { code: 'D7140', desc: 'Extracción simple de pieza erupcionada o raíz expuesta' },
  { code: 'D7210', desc: 'Extracción quirúrgica de pieza erupcionada (colgajo, osteotomía o odontosección)' },
  { code: 'D7240', desc: 'Extracción de pieza retenida totalmente en hueso' },
  { code: 'D9110', desc: 'Tratamiento paliativo de urgencia para dolor dental' },
  { code: 'D9310', desc: 'Interconsulta con otro profesional' },
  { code: 'D9944', desc: 'Guarda oclusal rígida, arcada completa' },
]);

const CDT_MAP = Object.freeze(Object.fromEntries(CDT_CATALOG.map((c) => [c.code, c.desc])));

module.exports = { CDT_CATALOG, CDT_MAP };
