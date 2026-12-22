import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_FILE = path.join(__dirname, 'toys.json');
export const INITIAL_TOYS = [];
class ToyStore {
  constructor() {
    this.toys = [];
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.toys = parsed;
          if (this.toys.length > 0) {
            this.ensureModelAndPackagingFields();
            this.ensureValidImagePaths();
          }
        } else {
          this.toys = [];
          this.save();
        }
      } else {
        this.toys = [];
        this.save();
      }
    } catch {
      this.toys = [];
      this.save();
    }
  }

  seedInitial() {
    this.toys = [...INITIAL_TOYS];
    this.save();
    return this.toys;
  }

  clearAll() {
    this.toys = [];
    this.save();
  }

  ensureValidImagePaths() {
    if (!this.toys || this.toys.length === 0) return;
    let modified = false;
    for (const toy of this.toys) {
      if (!toy.image_path && toy.inventory_number) {
        const candidateRel = `${toy.inventory_number}/main.jpg`;
        const fullPath = path.join(__dirname, '..', 'photos', candidateRel);
        if (fs.existsSync(fullPath)) {
          toy.image_path = candidateRel;
          modified = true;
        }
      }
      if (!Array.isArray(toy.photos) || toy.photos.length === 0) {
        if (toy.image_path) {
          toy.photos = [toy.image_path];
          modified = true;
        }
      }
    }
    if (modified) {
      this.save();
    }
  }

   ensureModelAndPackagingFields() {
    if (!this.toys || this.toys.length === 0) return;
    let modified = false;
    for (const toy of this.toys) {
      if (!toy.model_id) {
        toy.model_id = `model_${toy.id}`;
        modified = true;
      }
      if (toy.has_box === undefined) {
        toy.has_box = null;
        modified = true;
      }
    }
    if (modified) {
      this.save();
       }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, JSON.stringify(this.toys, null, 2), 'utf-8');
    } catch (err) {
      console.warn('Could not save toys to disk:', err);
    }
  }

  getAll() {
    return [...this.toys];
  }

  getById(id) {
    if (id === undefined || id === null) return null;
    const numId = Number(id);
    const strId = String(id).trim();
    return this.toys.find(t => (
      (!isNaN(numId) && t.id === numId) ||
      String(t.id) === strId ||
      t.inventory_number === strId
    )) || null;
  }

  getByInventoryNumber(inv) {
    if (!inv) return null;
    return this.toys.find(t => t.inventory_number === inv.trim()) || null;
  }

  // Returns other physical instances of the same model (excluding the given toy)
  getOtherInstances(toy) {
    if (!toy) return [];
    const modelId = toy.model_id;
    return this.toys
      .filter(t => t.id !== toy.id && (
        (modelId && t.model_id && t.model_id === modelId) ||
        (!modelId && t.name && toy.name && t.name.toLowerCase() === toy.name.toLowerCase() && t.brand && toy.brand && t.brand.toLowerCase() === toy.brand.toLowerCase())
      ))
      .map(t => this.formatToy(t, { skipOthers: true }));
  }

  // Returns total physical count of copies of this model
  getDuplicatesCount(toy) {
    if (!toy) return 1;
    const modelId = toy.model_id;
    const copies = this.toys.filter(t => (
      (modelId && t.model_id && t.model_id === modelId) ||
      (!modelId && t.name && toy.name && t.name.toLowerCase() === toy.name.toLowerCase() && t.brand && toy.brand && t.brand.toLowerCase() === toy.brand.toLowerCase())
    ));
    return copies.length;
  }

  hasDuplicates(toy) {
    return this.getDuplicatesCount(toy) > 1;
  }

  formatToy(toy, options = {}) {
    if (!toy) return null;
    const locParts = [
      toy.country,
      toy.city,
      toy.museum,
      toy.building,
      toy.hall,
      toy.rack,
      toy.display_case,
      toy.shelf,
      toy.slot
    ].filter(Boolean);

    // Поддержка трех состояний упаковки:
    // true -> 'yes' ('Сохранена')
    // false -> 'no' ('Нет')
    // null / undefined -> 'unknown' ('Не установлено')
    let packagingStatus = 'unknown';
    let packagingLabel = 'Не установлено';
    if (toy.has_box === true) {
      packagingStatus = 'yes';
      packagingLabel = 'Сохранена';
    } else if (toy.has_box === false) {
      packagingStatus = 'no';
      packagingLabel = 'Нет';
    }

    const duplicatesCount = this.getDuplicatesCount(toy);
    const hasDuplicates = duplicatesCount > 1;

    let otherInstances = [];
    if (!options.skipOthers) {
      otherInstances = this.getOtherInstances(toy);
    }

    const photos = Array.isArray(toy.photos) && toy.photos.length
      ? toy.photos
      : (toy.image_path ? [toy.image_path] : []);
    const boxPhotos = Array.isArray(toy.box_photos) ? toy.box_photos : [];

    const displayMuseum = (!toy.museum || /^popov\s+toy\s+museum$/i.test(String(toy.museum).trim()))
      ? 'ART TOYS MUSEUM'
      : toy.museum;

    return {
      ...toy,
      museum: displayMuseum,
      photos,
      box_photos: boxPhotos,
      is_on_loan: Boolean(toy.is_on_loan),
      location: toy.is_on_loan
        ? `ВРЕМЕННО ВЫВЕЗЕН: ${toy.loan_destination || 'Временная выставка'}`
        : (locParts.join(' · ') || 'Место не назначено'),
      duplicates_count: duplicatesCount,
      has_duplicates: hasDuplicates,
      other_instances: otherInstances,
      packaging_status: packagingStatus,
      packaging_label: packagingLabel
    };
  }

  nextInventoryNumber() {
    let maxNum = 0;
    for (const toy of this.toys) {
      const match = (toy.inventory_number || '').match(/PM-TOY-(\d+)/);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }
    const nextVal = maxNum + 1;
    return `PM-TOY-${String(nextVal).padStart(5, '0')}`;
  }

  create(toyData) {
    const id = this.toys.length ? Math.max(...this.toys.map(t => t.id || 0)) + 1 : 1;
    const inv = toyData.inventory_number || this.nextInventoryNumber();
    const modelId = toyData.model_id || `model_${id}`;

    let hasBox = null;
    if (toyData.has_box === true || toyData.has_box === 'true' || toyData.has_box === 'yes' || toyData.has_box === 1) {
      hasBox = true;
    } else if (toyData.has_box === false || toyData.has_box === 'false' || toyData.has_box === 'no' || toyData.has_box === 0) {
      hasBox = false;
    }

    const newToy = {
      id,
      inventory_number: inv,
      model_id: modelId,
      name: toyData.name || 'Новый экспонат',
      series: toyData.series || '',
      brand: toyData.brand || '',
      toy_type: toyData.toy_type || '',
      author: toyData.author || '',
      rarity: toyData.rarity || '',
      height: toyData.height || '',
      release_year: toyData.release_year ? Number(toyData.release_year) : null,
      material: toyData.material || '',
      production_country: toyData.production_country || '',
      condition: toyData.condition || 'Музейное хранение (Mint)',
      status: toyData.is_on_loan ? 'temporarily_removed' : (toyData.status || 'in_collection'),
      is_on_loan: Boolean(toyData.is_on_loan),
      loan_destination: toyData.loan_destination || '',
      loan_reason: toyData.loan_reason || '',
      loan_date_out: toyData.loan_date_out || '',
      loan_expected_return_date: toyData.loan_expected_return_date || '',
      loan_responsible_person: toyData.loan_responsible_person || '',
      base_room_id: toyData.base_room_id || '',
      base_location_detail: toyData.base_location_detail || '',
      has_box: hasBox,
      box_condition: toyData.box_condition || '',
      box_notes: toyData.box_notes || '',
      box_storage_detail: toyData.box_storage_detail || '',
      box_storage_room_id: toyData.box_storage_room_id || '',
      box_photos: Array.isArray(toyData.box_photos) ? toyData.box_photos : [],
      market_price: toyData.market_price ? Number(toyData.market_price) : null,
      purchase_price: toyData.purchase_price ? Number(toyData.purchase_price) : null,
      currency: toyData.currency || 'USD',
      country: toyData.country || 'Thailand',
      city: toyData.city || 'Phuket',
      museum: toyData.museum || 'ART TOYS MUSEUM',
      building: toyData.building || '',
      hall: toyData.hall || '',
      rack: toyData.rack || '',
      display_case: toyData.display_case || '',
      shelf: toyData.shelf || '',
      slot: toyData.slot || '',
      description: toyData.description || '',
      image_path: toyData.image_path || '',
      model_3d_url: toyData.model_3d_url || toyData.model_3d || '',
      photos: Array.isArray(toyData.photos) ? toyData.photos : (toyData.image_path ? [toyData.image_path] : []),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    this.toys.unshift(newToy);
    this.save();
    return newToy;
  }

  // Duplicate an existing model as a new physical instance
  duplicate(sourceId, overrides = {}) {
    const source = this.getById(sourceId);
    if (!source) return null;

    const id = this.toys.length ? Math.max(...this.toys.map(t => t.id || 0)) + 1 : 1;
    const inv = overrides.inventory_number || this.nextInventoryNumber();
    const modelId = source.model_id || `model_${source.id}`;

    let hasBox = null;
    if (overrides.has_box !== undefined) {
      if (overrides.has_box === true || overrides.has_box === 'true' || overrides.has_box === 'yes' || overrides.has_box === 1) {
        hasBox = true;
      } else if (overrides.has_box === false || overrides.has_box === 'false' || overrides.has_box === 'no' || overrides.has_box === 0) {
        hasBox = false;
      }
    }

    const newInstance = {
      id,
      inventory_number: inv,
      model_id: modelId, // СВЯЗАН С ТОЙ ЖЕ МОДЕЛЬЮ
      name: source.name,
      series: source.series,
      brand: source.brand,
      toy_type: source.toy_type || '',
      author: source.author,
      rarity: source.rarity,
      height: source.height,
      release_year: source.release_year,
      material: source.material,
      production_country: source.production_country,
      description: overrides.description || source.description,
      // ИНДИВИДУАЛЬНЫЕ ХАРАКТЕРИСТИКИ ЭКЗЕМПЛЯРА:
      condition: overrides.condition || 'Музейное хранение (Mint)',
      status: overrides.status || 'in_collection',
      is_on_loan: Boolean(overrides.is_on_loan),
      loan_destination: overrides.loan_destination || '',
      loan_reason: overrides.loan_reason || '',
      loan_date_out: overrides.loan_date_out || '',
      loan_expected_return_date: overrides.loan_expected_return_date || '',
      loan_responsible_person: overrides.loan_responsible_person || '',
      market_price: overrides.market_price !== undefined ? Number(overrides.market_price) : source.market_price,
      purchase_price: overrides.purchase_price !== undefined ? Number(overrides.purchase_price) : source.purchase_price,
      currency: overrides.currency || source.currency || 'USD',
      country: overrides.country || source.country || 'Thailand',
      city: overrides.city || source.city || 'Phuket',
      museum: overrides.museum || source.museum || 'ART TOYS MUSEUM',
      room_id: overrides.room_id || source.room_id || '',
      building: overrides.building || source.building || 'Главный павильон',
      hall: overrides.hall || source.hall || '',
      rack: overrides.rack !== undefined ? overrides.rack : '',
      display_case: overrides.display_case !== undefined ? overrides.display_case : '',
      shelf: overrides.shelf !== undefined ? overrides.shelf : '',
      slot: overrides.slot !== undefined ? overrides.slot : '',
      image_path: overrides.image_path || source.image_path || '',
      model_3d_url: overrides.model_3d_url !== undefined ? overrides.model_3d_url : (source.model_3d_url || ''),
      photos: Array.isArray(overrides.photos) ? overrides.photos : (source.photos || [source.image_path].filter(Boolean)),
      // ИНДИВИДУАЛЬНЫЕ ХАРАКТЕРИСТИКИ УПАКОВКИ:
      has_box: hasBox,
      box_condition: overrides.box_condition || '',
      box_notes: overrides.box_notes || '',
      box_storage_detail: overrides.box_storage_detail || '',
      box_storage_room_id: overrides.box_storage_room_id || '',
      box_photos: Array.isArray(overrides.box_photos) ? overrides.box_photos : [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    this.toys.push(newInstance);
    this.save();
    return newInstance;
  }

  update(id, updates) {
    const strId = String(id).trim();
    const numId = Number(id);
    const index = this.toys.findIndex(t => (
      (!isNaN(numId) && t.id === numId) ||
      String(t.id) === strId ||
      t.inventory_number === strId
    ));
    if (index === -1) return null;
    const current = this.toys[index];
    this.toys[index] = {
      ...current,
      ...updates,
      updated_at: new Date().toISOString()
    };
    this.save();
    return this.toys[index];
  }

  delete(id) {
    const strId = String(id).trim();
    const numId = Number(id);
    const index = this.toys.findIndex(t => (
      (!isNaN(numId) && t.id === numId) ||
      String(t.id) === strId ||
      t.inventory_number === strId
    ));
    if (index === -1) return false;
    const removed = this.toys.splice(index, 1)[0];
    this.save();
    return removed;
  }
}

export const store = new ToyStore();
