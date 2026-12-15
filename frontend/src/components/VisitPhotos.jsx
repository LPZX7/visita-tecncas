export default function VisitPhotos({ value, onChange, onError }) {
  async function addPhotos(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (files.length + value.length > 3) return onError('Selecione até 3 fotos.');
    try {
      const images = await Promise.all(files.map((file) => new Promise((resolve, reject) => {
        if (!['image/jpeg', 'image/png'].includes(file.type)) return reject(new Error('Use fotos JPEG ou PNG.'));
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = () => {
          const image = new Image();
          image.onerror = reject;
          image.onload = () => {
            const scale = Math.min(1, 900 / Math.max(image.width, image.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(image.width * scale);
            canvas.height = Math.round(image.height * scale);
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL('image/jpeg', 0.65));
          };
          image.src = reader.result;
        };
        reader.readAsDataURL(file);
      })));
      const next = [...value, ...images];
      if (next.join('').length > 750000) return onError('As fotos excedem o tamanho permitido. Use imagens menores.');
      onChange(next);
    } catch (error) {
      onError(error.message || 'Não foi possível ler a foto.');
    }
  }
  return <div className="form-field">
    <label>Fotos do atendimento (opcional)
      <input className="form-input" type="file" accept="image/jpeg,image/png" multiple onChange={addPhotos} disabled={value.length >= 3} />
    </label>
    {value.map((photo, index) => <div key={index} className="row-actions">
      <img src={photo} alt={`Foto ${index + 1}`} style={{ width: 80, height: 60, objectFit: 'cover' }} />
      <button type="button" className="btn btn-outline btn-sm" onClick={() => onChange(value.filter((_, i) => i !== index))}>Remover foto</button>
    </div>)}
  </div>;
}
